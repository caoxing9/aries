use super::super::{
    DEFAULT_PREVIEW_MAX_BYTES, MAX_PREVIEW_BYTES, agent_by_token, is_safe_id, root_of, text,
};
use super::storage::{
    board_shared_dir, open_board_shared_dir, read_bounded_preview_from_shared, shared_entry_name,
};
use crate::{
    host::{Shared, envelope},
    state::State,
};
use serde_json::{Value, json};
use std::fs;

pub(super) fn resolve_board_id_scoped(
    state: &State,
    request: &Value,
    require_active_caller: bool,
) -> Result<String, String> {
    if let Some(tok) = request["token"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let caller = agent_by_token(state, tok)?;
        if require_active_caller
            && state
                .agents
                .get(&caller)
                .is_some_and(|a| !a["archivedAt"].is_null())
        {
            return Err("Agent conversation is archived".into());
        }
        let caller_root = root_of(state, &caller);
        if let Some(aid) = request["agentId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && aid != caller
        {
            return Err("agentId does not match authenticated agent token".into());
        }
        if let Some(bid) = request["boardId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && bid != caller_root
        {
            return Err("Cannot access a board outside this orchestration tree".into());
        }
        return Ok(caller_root);
    }
    if let Some(bid) = request["boardId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !is_safe_id(bid) {
            return Err("Invalid boardId".into());
        }
        return Ok(bid.to_owned());
    }
    if let Some(aid) = request["agentId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(root_of(state, aid));
    }
    Err("Missing token, agentId, or boardId".into())
}

pub(in crate::orchestration) fn handle_board_sync(
    shared: &Shared,
    request: &Value,
) -> Option<Result<Value, String>> {
    let kind = request["type"].as_str()?;
    let reply = |mut payload: Value| {
        payload["requestId"] = request["requestId"].clone();
        envelope(&kind.replace("request", "response"), payload)
    };
    match kind {
        "agent.board.list.request" => Some(handle_list(shared, request).map(reply)),
        "agent.board.read.request" => Some(handle_read(shared, request).map(reply)),
        _ => super::rpc_write::handle(shared, kind, request, &reply),
    }
}

fn handle_list(shared: &Shared, request: &Value) -> Result<Value, String> {
    let host = shared.borrow();
    let from_token = request["token"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let explicit_board = request["boardId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let explicit_agent = request["agentId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if from_token.is_none() && explicit_board.is_none() && explicit_agent.is_none() {
        let boards: Vec<Value> = host.state.boards.values().cloned().collect();
        return Ok(json!({ "boards": boards }));
    }
    let board_id = if let Some(tok) = from_token {
        let caller = agent_by_token(&host.state, tok)?;
        let caller_root = root_of(&host.state, &caller);
        if let Some(aid) = explicit_agent
            && aid != caller
        {
            return Err("agentId does not match authenticated agent token".into());
        }
        if let Some(bid) = explicit_board
            && bid != caller_root
        {
            return Err("Cannot list a board outside this orchestration tree".into());
        }
        caller_root
    } else if let Some(bid) = explicit_board {
        if !is_safe_id(bid) {
            return Err("Invalid boardId".into());
        }
        bid.to_owned()
    } else {
        let aid = explicit_agent.ok_or("Missing agentId or boardId")?;
        root_of(&host.state, aid)
    };
    let board = host.state.boards.get(&board_id).cloned();
    let shared_dir = board.as_ref().map(|_| {
        let dir = board_shared_dir(&host.home, &board_id);
        fs::canonicalize(&dir).unwrap_or(dir).display().to_string()
    });
    let items = board
        .as_ref()
        .and_then(|b| b["items"].as_array())
        .cloned()
        .unwrap_or_default();
    Ok(json!({
        "boardId": board_id,
        "sharedDir": shared_dir,
        "board": board,
        "items": items,
    }))
}

fn handle_read(shared: &Shared, request: &Value) -> Result<Value, String> {
    let item_id = text(request, "itemId")?.to_owned();
    if !is_safe_id(&item_id) {
        return Err("Invalid itemId".into());
    }
    let max_bytes = request["maxBytes"]
        .as_u64()
        .map(|n| (n as usize).clamp(1024, MAX_PREVIEW_BYTES))
        .unwrap_or(DEFAULT_PREVIEW_MAX_BYTES);
    let host = shared.borrow();
    let board_id = if let Some(tok) = request["token"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let caller = agent_by_token(&host.state, tok)?;
        let caller_root = root_of(&host.state, &caller);
        if let Some(aid) = request["agentId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && aid != caller
        {
            return Err("agentId does not match authenticated agent token".into());
        }
        if let Some(bid) = request["boardId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && bid != caller_root
        {
            return Err("Cannot read a board outside this orchestration tree".into());
        }
        caller_root
    } else if let Some(bid) = request["boardId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !is_safe_id(bid) {
            return Err("Invalid boardId".into());
        }
        bid.to_owned()
    } else if let Some(aid) = request["agentId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        root_of(&host.state, aid)
    } else {
        return Err("Missing token, agentId, or boardId".into());
    };
    let board = host
        .state
        .boards
        .get(&board_id)
        .ok_or("No collaboration board exists for this conversation")?;
    let item = board["items"]
        .as_array()
        .and_then(|arr| {
            arr.iter()
                .find(|it| it["id"].as_str() == Some(item_id.as_str()))
        })
        .ok_or("Unknown board item")?
        .clone();
    let rel = item["path"]
        .as_str()
        .ok_or("Board item has no backing file")?;
    let filename = shared_entry_name(rel)?;
    let shared_dir = open_board_shared_dir(&host.home, &board_id)?;
    let (content, truncated, is_binary, size_bytes) =
        read_bounded_preview_from_shared(&shared_dir, &filename, max_bytes)?;
    let abs_path = board_shared_dir(&host.home, &board_id).join(&filename);
    Ok(json!({
        "boardId": board_id,
        "item": item,
        "absolutePath": abs_path.display().to_string(),
        "content": content,
        "truncated": truncated,
        "isBinary": is_binary,
        "sizeBytes": size_bytes,
    }))
}
