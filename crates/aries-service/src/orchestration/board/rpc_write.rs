use super::super::{
    MAX_BOARD_CONTENT_BYTES, MAX_BOARD_ITEMS, MAX_BOARD_SOURCE_BYTES, agent_by_token, is_safe_id,
    now, root_of, text, truncate_chars,
};
use super::artifacts::validate_rel_path;
use super::rpc::resolve_board_id_scoped;
use super::sanitize_board_filename;
use super::storage::{
    SharedDirLookup, board_entry_equals_bytes, board_shared_dir, content_digest_hex, ensure_board,
    open_board_shared_dir, open_board_shared_dir_opt, read_bounded_preview_from_shared,
    remove_board_item_entry, shared_entry_name, summarize_board_text, write_board_entry_atomic,
};
use crate::{host::Shared, state::id};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub(super) fn handle(
    shared: &Shared,
    kind: &str,
    request: &Value,
    reply: &impl Fn(Value) -> Value,
) -> Option<Result<Value, String>> {
    match kind {
        "agent.board.publish.request" => Some(handle_publish(shared, request).map(reply)),
        "agent.board.update.request" => Some(handle_update(shared, request).map(reply)),
        "agent.board.delete.request" => Some(handle_delete(shared, request).map(reply)),
        _ => None,
    }
}

fn opt_trimmed<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key].as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn handle_publish(shared: &Shared, request: &Value) -> Result<Value, String> {
    let title = truncate_chars(text(request, "title")?, 160);
    let kind = request["kind"]
        .as_str()
        .map(str::trim)
        .filter(|s| matches!(*s, "note" | "file" | "diff" | "verdict"))
        .unwrap_or("note")
        .to_owned();
    let explicit_summary = opt_trimmed(request, "summary").map(|s| truncate_chars(s, 280));
    let content = request["content"].as_str();
    let source_path = opt_trimmed(request, "sourcePath");
    if content.is_none() && source_path.is_none() {
        return Err("Either content or sourcePath is required".into());
    }

    let mut host = shared.borrow_mut();
    let caller_id = if let Some(tok) = opt_trimmed(request, "token") {
        let caller = agent_by_token(&host.state, tok)?;
        if let Some(explicit) = opt_trimmed(request, "agentId")
            && explicit != caller
        {
            return Err("agentId does not match authenticated agent token".into());
        }
        caller
    } else {
        text(request, "agentId")?.to_owned()
    };
    let caller = host
        .state
        .agents
        .get(&caller_id)
        .ok_or("Unknown agent")?
        .clone();
    if !caller["archivedAt"].is_null() {
        return Err("Agent conversation is archived".into());
    }
    let board_id = root_of(&host.state, &caller_id);
    let workspace_dir = host
        .state
        .agents
        .get(&board_id)
        .and_then(|a| a["cwd"].as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            caller
                .pointer("/lineage/workspaceDir")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| caller["cwd"].as_str().filter(|s| !s.is_empty()))
        .unwrap_or_default()
        .to_owned();
    let _ = open_board_shared_dir_opt(&host.home, &board_id)?;
    let shared_root = ensure_board(&mut host, &board_id, &workspace_dir)?;
    let shared_dir = open_board_shared_dir(&host.home, &board_id)?;

    let (bytes, source_ext, auto_summary): (Vec<u8>, Option<String>, String) =
        if let Some(src_raw) = source_path {
            let caller_cwd = caller["cwd"].as_str().unwrap_or_default();
            let candidate = {
                let p = Path::new(src_raw);
                if p.is_absolute() {
                    p.to_path_buf()
                } else {
                    Path::new(caller_cwd).join(validate_rel_path(src_raw)?)
                }
            };
            let meta = fs::symlink_metadata(&candidate)
                .map_err(|_| format!("Source file not found: {src_raw}"))?;
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err("sourcePath must refer to a regular file".into());
            }
            let canon_src =
                fs::canonicalize(&candidate).map_err(|e| format!("Invalid sourcePath: {e}"))?;
            let mut allowed_roots: Vec<PathBuf> = Vec::new();
            for raw_root in [
                caller["cwd"].as_str(),
                caller.pointer("/lineage/runDir").and_then(Value::as_str),
                caller
                    .pointer("/lineage/worktreeDir")
                    .and_then(Value::as_str),
                caller
                    .pointer("/lineage/workspaceDir")
                    .and_then(Value::as_str),
            ]
            .into_iter()
            .flatten()
            .chain(
                caller["additionalDirectories"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str),
            ) {
                let trimmed = raw_root.trim();
                if !trimmed.is_empty()
                    && let Ok(c) = fs::canonicalize(trimmed)
                {
                    allowed_roots.push(c);
                }
            }
            if !allowed_roots.iter().any(|r| canon_src.starts_with(r)) {
                return Err(
                    "sourcePath must be inside the caller's workspace or run directory".into(),
                );
            }
            let len = fs::metadata(&canon_src).map_err(|e| e.to_string())?.len();
            if len as usize > MAX_BOARD_SOURCE_BYTES {
                return Err(format!(
                    "Source file exceeds {} MiB board limit",
                    MAX_BOARD_SOURCE_BYTES / (1024 * 1024)
                ));
            }
            let data = fs::read(&canon_src).map_err(|e| e.to_string())?;
            let ext = canon_src
                .extension()
                .and_then(|s| s.to_str())
                .map(str::to_owned);
            let fname = canon_src
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "file".to_owned());
            let summary = std::str::from_utf8(&data)
                .ok()
                .map(summarize_board_text)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("{fname} ({len} bytes)"));
            (data, ext, summary)
        } else {
            let text_body = content.unwrap_or_default();
            if text_body.len() > MAX_BOARD_CONTENT_BYTES {
                return Err(format!(
                    "Board item content exceeds {} MiB limit",
                    MAX_BOARD_CONTENT_BYTES / (1024 * 1024)
                ));
            }
            (
                text_body.as_bytes().to_vec(),
                None,
                summarize_board_text(text_body),
            )
        };

    let replace_existing = request["replaceExisting"] == true;
    let digest = content_digest_hex(&bytes);
    let mut legacy_checks = 0usize;
    let existing_match: Option<(usize, String, Value, Option<String>)> = host
        .state
        .boards
        .get(&board_id)
        .and_then(|b| b["items"].as_array())
        .and_then(|arr| {
            arr.iter().enumerate().rev().find_map(|(idx, it)| {
                let same_meta = it["authorAgentId"].as_str() == Some(caller_id.as_str())
                    && it["kind"].as_str() == Some(kind.as_str())
                    && it["title"].as_str() == Some(title.as_str());
                if !same_meta {
                    return None;
                }
                let should_replace = if replace_existing || kind == "verdict" {
                    true
                } else if it["sizeBytes"].as_u64() == Some(bytes.len() as u64) {
                    match it["contentDigest"].as_str() {
                        Some(existing_digest) => {
                            existing_digest == digest
                                && it["path"].as_str().is_some_and(|old_rel| {
                                    board_entry_equals_bytes(&shared_dir, old_rel, &bytes)
                                })
                        }
                        None => {
                            if legacy_checks >= 8 {
                                false
                            } else {
                                legacy_checks += 1;
                                it["path"].as_str().is_some_and(|old_rel| {
                                    board_entry_equals_bytes(&shared_dir, old_rel, &bytes)
                                })
                            }
                        }
                    }
                } else {
                    false
                };
                if !should_replace {
                    return None;
                }
                let old_id = it["id"].as_str()?.to_owned();
                let old_created = it["createdAt"].clone();
                let old_path = it["path"].as_str().map(str::to_owned);
                Some((idx, old_id, old_created, old_path))
            })
        });

    let item_id = existing_match
        .as_ref()
        .map(|(_, old_id, _, _)| old_id.clone())
        .unwrap_or_else(id);
    let filename = sanitize_board_filename(&item_id, &title, &kind, source_ext.as_deref());
    let new_rel = format!("shared/{filename}");
    shared_entry_name(&new_rel)?;
    write_board_entry_atomic(&shared_dir, &filename, &bytes)?;
    let target_file = shared_root.join(&filename);
    let size_bytes = bytes.len() as u64;
    let ts = now();
    let created_at = existing_match
        .as_ref()
        .map(|(_, _, c, _)| c.clone())
        .filter(|v| v.as_str().is_some_and(|s| !s.is_empty()))
        .unwrap_or_else(|| ts.clone());
    let mut item = json!({
        "id": item_id,
        "kind": kind,
        "title": title,
        "summary": explicit_summary.unwrap_or(auto_summary),
        "path": new_rel,
        "authorAgentId": caller_id,
        "provider": caller["provider"],
        "model": caller["model"],
        "sizeBytes": size_bytes,
        "contentDigest": digest,
        "createdAt": created_at,
    });
    if existing_match.is_some() {
        item["updatedAt"] = ts.clone();
    }
    let prev_board = host.state.boards.get(&board_id).cloned();
    let mut pruned_rels: Vec<String> = Vec::new();
    let updated_board = {
        let board = host
            .state
            .boards
            .get_mut(&board_id)
            .ok_or("Board missing after init")?;
        if !board["items"].is_array() {
            board["items"] = json!([]);
        }
        let arr = board["items"].as_array_mut().unwrap();
        if let Some((idx, _, _, _)) = existing_match
            && idx < arr.len()
        {
            arr.remove(idx);
        }
        arr.push(item.clone());
        if arr.len() > MAX_BOARD_ITEMS {
            let excess = arr.len() - MAX_BOARD_ITEMS;
            for old in arr.drain(0..excess) {
                if let Some(rel) = old["path"].as_str() {
                    pruned_rels.push(rel.to_owned());
                }
            }
        }
        board["updatedAt"] = ts;
        board.clone()
    };
    if let Err(err) = host.persist() {
        if let Some(prev) = prev_board {
            host.state.boards.insert(board_id.clone(), prev);
        }
        let overwrote_same_path = existing_match
            .as_ref()
            .and_then(|(_, _, _, old_rel)| old_rel.as_deref())
            == Some(new_rel.as_str());
        if !overwrote_same_path {
            let _ = remove_board_item_entry(&shared_dir, &new_rel);
        }
        return Err(err.to_string());
    }
    if let Some((_, _, _, Some(old_rel))) = &existing_match
        && old_rel != &new_rel
    {
        let _ = remove_board_item_entry(&shared_dir, old_rel);
    }
    for old_rel in &pruned_rels {
        let _ = remove_board_item_entry(&shared_dir, old_rel);
    }
    host.publish(
        "board_update",
        json!({"kind": "upsert", "board": updated_board}),
    );
    Ok(json!({
        "boardId": board_id,
        "item": item,
        "absolutePath": target_file.display().to_string(),
        "board": updated_board,
    }))
}

fn handle_update(shared: &Shared, request: &Value) -> Result<Value, String> {
    let item_id = text(request, "itemId")?.to_owned();
    if !is_safe_id(&item_id) {
        return Err("Invalid itemId".into());
    }
    let new_content = request["content"].as_str().ok_or("Missing content")?;
    if new_content.len() > MAX_BOARD_CONTENT_BYTES {
        return Err(format!(
            "Board item content exceeds {} MiB limit",
            MAX_BOARD_CONTENT_BYTES / (1024 * 1024)
        ));
    }
    let new_title = opt_trimmed(request, "title").map(|s| truncate_chars(s, 160));
    let explicit_summary = opt_trimmed(request, "summary").map(|s| truncate_chars(s, 280));
    let expected_updated_at = opt_trimmed(request, "expectedUpdatedAt");

    let mut host = shared.borrow_mut();
    let board_id = resolve_board_id_scoped(&host.state, request, true)?;
    let (rel, current_rev) = {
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
            .ok_or("Unknown board item")?;
        let path = item["path"]
            .as_str()
            .ok_or("Board item has no backing file")?
            .to_owned();
        let rev = item["updatedAt"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| item["createdAt"].as_str().filter(|s| !s.is_empty()))
            .map(str::to_owned);
        (path, rev)
    };
    if let Some(expected) = expected_updated_at
        && current_rev.as_deref() != Some(expected)
    {
        return Err(
            "Shared note changed while you were editing; refresh to view the latest version".into(),
        );
    }
    let filename = shared_entry_name(&rel)?;
    let shared_dir = open_board_shared_dir(&host.home, &board_id)?;
    let (_, _, is_binary, _) = read_bounded_preview_from_shared(&shared_dir, &filename, 8192)?;
    if is_binary {
        return Err("Binary board items cannot be edited inline".into());
    }
    let new_bytes = new_content.as_bytes();
    let digest = content_digest_hex(new_bytes);
    write_board_entry_atomic(&shared_dir, &filename, new_bytes)?;
    let abs_path = board_shared_dir(&host.home, &board_id).join(&filename);
    let updated_at = now();
    let size_bytes = new_bytes.len() as u64;
    let summary = explicit_summary.unwrap_or_else(|| summarize_board_text(new_content));
    let prev_board = host.state.boards.get(&board_id).cloned();
    let (updated_item, updated_board) = {
        let board = host
            .state
            .boards
            .get_mut(&board_id)
            .ok_or("No collaboration board exists for this conversation")?;
        let arr = board["items"].as_array_mut().ok_or("Unknown board item")?;
        let slot = arr
            .iter_mut()
            .find(|it| it["id"].as_str() == Some(item_id.as_str()))
            .ok_or("Unknown board item")?;
        if let Some(title) = new_title {
            slot["title"] = json!(title);
        }
        slot["summary"] = json!(summary);
        slot["sizeBytes"] = json!(size_bytes);
        slot["contentDigest"] = json!(digest);
        slot["updatedAt"] = updated_at.clone();
        let item_clone = slot.clone();
        board["updatedAt"] = updated_at;
        (item_clone, board.clone())
    };
    if let Err(err) = host.persist() {
        if let Some(prev) = prev_board {
            host.state.boards.insert(board_id.clone(), prev);
        }
        return Err(err.to_string());
    }
    host.publish(
        "board_update",
        json!({"kind": "upsert", "board": updated_board}),
    );
    Ok(json!({
        "boardId": board_id,
        "item": updated_item,
        "absolutePath": abs_path.display().to_string(),
        "board": updated_board,
    }))
}

fn handle_delete(shared: &Shared, request: &Value) -> Result<Value, String> {
    let clear_all = request["clearAll"] == true;
    let item_id = opt_trimmed(request, "itemId").map(str::to_owned);
    if !clear_all && item_id.is_none() {
        return Err("Missing itemId or clearAll".into());
    }
    if clear_all && item_id.is_some() {
        return Err("Specify either itemId or clearAll, not both".into());
    }
    if let Some(ref iid) = item_id
        && !is_safe_id(iid)
    {
        return Err("Invalid itemId".into());
    }

    let mut host = shared.borrow_mut();
    let board_id = resolve_board_id_scoped(&host.state, request, true)?;
    if !host.state.boards.contains_key(&board_id) {
        if clear_all {
            return Ok(json!({
                "boardId": board_id,
                "deletedIds": [],
                "deletedCount": 0,
                "board": Value::Null,
            }));
        }
        return Err("No collaboration board exists for this conversation".into());
    }

    let shared_dir_lookup = open_board_shared_dir_opt(&host.home, &board_id)?;
    let prev_board = host.state.boards.get(&board_id).cloned();
    let updated_at = now();
    let (removed_items, updated_board) = {
        let board = host
            .state
            .boards
            .get_mut(&board_id)
            .ok_or("No collaboration board exists for this conversation")?;
        if !board["items"].is_array() {
            board["items"] = json!([]);
        }
        let arr = board["items"].as_array_mut().unwrap();
        let removed: Vec<Value> = if clear_all {
            std::mem::take(arr)
        } else {
            let target_id = item_id.as_deref().unwrap();
            let pos = arr
                .iter()
                .position(|it| it["id"].as_str() == Some(target_id))
                .ok_or("Unknown board item")?;
            vec![arr.remove(pos)]
        };
        board["updatedAt"] = updated_at;
        (removed, board.clone())
    };
    if let Err(err) = host.persist() {
        if let Some(prev) = prev_board {
            host.state.boards.insert(board_id.clone(), prev);
        }
        return Err(err.to_string());
    }
    let mut deleted_ids = Vec::with_capacity(removed_items.len());
    let mut cleanup_errors: Vec<String> = Vec::new();
    for old in &removed_items {
        if let Some(oid) = old["id"].as_str() {
            deleted_ids.push(oid.to_owned());
        }
        if let SharedDirLookup::Open(ref shared_dir) = shared_dir_lookup
            && let Some(old_rel) = old["path"].as_str()
            && let Err(err) = remove_board_item_entry(shared_dir, old_rel)
        {
            cleanup_errors.push(err);
        }
    }
    host.publish(
        "board_update",
        json!({"kind": "upsert", "board": updated_board}),
    );
    let mut payload = json!({
        "boardId": board_id,
        "deletedIds": deleted_ids,
        "deletedCount": removed_items.len(),
        "board": updated_board,
    });
    if !cleanup_errors.is_empty() {
        payload["cleanupErrors"] = json!(cleanup_errors);
    }
    Ok(payload)
}
