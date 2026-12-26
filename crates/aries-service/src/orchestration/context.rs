use super::board::{read_bounded_preview, validate_rel_path};
use super::lifecycle::write_review_diff_artifact;
use super::*;

#[derive(Clone, Debug)]
pub(super) enum SpawnContextAttachment {
    Message { text: String, label: Option<String> },
    File { path: String },
    Board { item_id: String },
}

#[derive(Clone, Debug)]
pub(super) struct SpawnContextSpec {
    pub(super) mode: String,
    pub(super) attachments: Vec<SpawnContextAttachment>,
    pub(super) include_diff: bool,
}

pub(super) fn parse_spawn_context(val: &Value) -> Result<Option<SpawnContextSpec>, String> {
    if val.is_null() {
        return Ok(None);
    }
    if !val.is_object() {
        return Err("Invalid context: expected object".into());
    }
    let mut attachments = Vec::new();
    if let Some(arr) = val.get("attachments")
        && !arr.is_null()
    {
        let items = arr
            .as_array()
            .ok_or("Invalid context.attachments: expected array")?;
        if items.len() > MAX_CONTEXT_ATTACHMENTS {
            return Err(format!(
                "Too many context attachments (max {MAX_CONTEXT_ATTACHMENTS})"
            ));
        }
        for entry in items {
            let kind = entry["kind"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("Context attachment missing kind")?;
            match kind {
                "message" => {
                    let body = entry["text"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or("Message attachment missing text")?;
                    let label = entry["label"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| truncate_chars(s, 120));
                    attachments.push(SpawnContextAttachment::Message {
                        text: truncate_chars(body, MAX_ATTACHED_MESSAGE_CHARS),
                        label,
                    });
                }
                "file" => {
                    let path = entry["path"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or("File attachment missing path")?;
                    attachments.push(SpawnContextAttachment::File {
                        path: path.to_owned(),
                    });
                }
                "board" => {
                    let item_id = entry["itemId"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or("Board attachment missing itemId")?;
                    if !is_safe_id(item_id) {
                        return Err(format!("Invalid board itemId '{item_id}'"));
                    }
                    attachments.push(SpawnContextAttachment::Board {
                        item_id: item_id.to_owned(),
                    });
                }
                other => {
                    return Err(format!(
                        "Unsupported context attachment kind '{other}' (expected message, file, or board)"
                    ));
                }
            }
        }
    }
    let include_diff = val["includeDiff"].as_bool().unwrap_or(false);
    let mode = match val["mode"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(m @ ("clean" | "brief" | "attach" | "diff")) => m.to_owned(),
        Some(other) => {
            return Err(format!(
                "Unsupported context mode '{other}' (expected clean, brief, attach, or diff)"
            ));
        }
        None => {
            if !attachments.is_empty() {
                "attach".to_owned()
            } else if include_diff {
                "diff".to_owned()
            } else {
                "clean".to_owned()
            }
        }
    };
    Ok(Some(SpawnContextSpec {
        mode,
        attachments,
        include_diff,
    }))
}

/// Strictly validates & reads a file attachment inside `parent_cwd`,
/// `<boardDir>/shared`, or `<boardDir>/runs` — rejecting any traversal or symlink escape.
pub(super) fn read_attached_context_file(
    home: &Path,
    root_id: &str,
    parent_cwd: &str,
    raw_path: &str,
) -> Result<String, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("Invalid attached file path".into());
    }
    let p = Path::new(trimmed);
    if p.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(format!("Path traversal not allowed: {raw_path}"));
    }
    let candidate = if p.is_absolute() {
        p.to_path_buf()
    } else {
        let rel = validate_rel_path(trimmed)?;
        Path::new(parent_cwd).join(rel)
    };
    let meta = fs::symlink_metadata(&candidate)
        .map_err(|_| format!("Attached file not found: {raw_path}"))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(format!(
            "Attached file must be a regular non-symlink file: {raw_path}"
        ));
    }
    let canon_file =
        fs::canonicalize(&candidate).map_err(|e| format!("Invalid attached file path: {e}"))?;

    let mut allowed_roots: Vec<std::path::PathBuf> = Vec::new();
    let canon_ws = fs::canonicalize(parent_cwd).ok();
    if let Some(ref ws) = canon_ws {
        allowed_roots.push(ws.clone());
    }
    if is_safe_id(root_id) {
        if let Ok(shared) = fs::canonicalize(board_shared_dir(home, root_id)) {
            allowed_roots.push(shared);
        }
        if let Ok(runs) = fs::canonicalize(board_runs_dir(home, root_id)) {
            allowed_roots.push(runs);
        }
    }
    if !allowed_roots
        .iter()
        .any(|root| canon_file.starts_with(root))
    {
        return Err(format!(
            "Path traversal not allowed: attached file escapes workspace or board directories ({raw_path})"
        ));
    }

    let (content, truncated, is_binary, size_bytes) =
        read_bounded_preview(&canon_file, MAX_ATTACHED_FILE_BYTES)?;
    let display_name = canon_ws
        .as_ref()
        .and_then(|ws| canon_file.strip_prefix(ws).ok())
        .map(|rel| rel.display().to_string())
        .unwrap_or_else(|| {
            canon_file
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| trimmed.to_owned())
        });
    if is_binary {
        Ok(format!(
            "### Attached File: `{display_name}`\n[Binary file ({size_bytes} bytes) at `{}`]",
            canon_file.display()
        ))
    } else {
        let trunc_note = if truncated {
            format!(
                "\n…(truncated at {} bytes of {size_bytes}; full file at `{}`)",
                MAX_ATTACHED_FILE_BYTES,
                canon_file.display()
            )
        } else {
            String::new()
        };
        Ok(format!(
            "### Attached File: `{display_name}`\n```\n{content}\n```{trunc_note}"
        ))
    }
}

/// Strictly validates & reads a board item attachment from `root_id`'s board.
pub(super) fn read_attached_board_item(
    home: &Path,
    state: &State,
    root_id: &str,
    item_id: &str,
) -> Result<String, String> {
    let board = state
        .boards
        .get(root_id)
        .ok_or("No collaboration board exists for this conversation")?;
    let item = board["items"]
        .as_array()
        .and_then(|arr| arr.iter().find(|it| it["id"].as_str() == Some(item_id)))
        .ok_or_else(|| format!("Unknown board item '{item_id}'"))?;
    let title = item["title"].as_str().unwrap_or(item_id);
    let kind = item["kind"].as_str().unwrap_or("note");
    let rel = item["path"]
        .as_str()
        .ok_or("Board item has no backing file")?;
    let rel_clean = validate_rel_path(rel)?;
    let shared_root = fs::canonicalize(board_shared_dir(home, root_id))
        .map_err(|_| "Board directory no longer exists".to_owned())?;
    let full_raw = board_dir(home, root_id).join(&rel_clean);
    let canon_file =
        fs::canonicalize(&full_raw).map_err(|_| "Board item file no longer exists".to_owned())?;
    if !canon_file.starts_with(&shared_root) {
        return Err("Board item path escapes shared directory".into());
    }
    let (content, truncated, is_binary, size_bytes) =
        read_bounded_preview(&canon_file, MAX_ATTACHED_FILE_BYTES)?;
    if is_binary {
        Ok(format!(
            "### Attached Board Item: `{title}` ({kind}, id `{item_id}`)\n[Binary file ({size_bytes} bytes) at `{}`]",
            canon_file.display()
        ))
    } else {
        let trunc_note = if truncated {
            format!(
                "\n…(truncated at {} bytes of {size_bytes}; full item at `{}`)",
                MAX_ATTACHED_FILE_BYTES,
                canon_file.display()
            )
        } else {
            String::new()
        };
        Ok(format!(
            "### Attached Board Item: `{title}` ({kind}, id `{item_id}`)\n{content}{trunc_note}"
        ))
    }
}

pub(super) fn format_review_diff_context(
    home: &Path,
    worker_id: &str,
    child_cwd: &str,
    diff: &git::ReviewDiff,
    review_diff_dir: &mut Option<String>,
) -> String {
    let artifact_note = diff
        .full_patch
        .as_deref()
        .and_then(|full| write_review_diff_artifact(home, worker_id, full))
        .map(|path| {
            if let Some(dir) = path.parent().and_then(Path::to_str) {
                *review_diff_dir = Some(dir.to_owned());
            }
            format!(
                "\nNote: Inline diff above was truncated ({} bytes total). The complete uncommitted patch is saved at `{}` — read or search that file to inspect omitted hunks.",
                diff.total_bytes,
                path.display()
            )
        })
        .unwrap_or_default();
    format!(
        "[Aries Workspace Diff · Uncommitted Changes in `{child_cwd}`]\n```diff\n{}\n```{artifact_note}\n[Use file read/search tools for any surrounding context needed.]",
        diff.inline
    )
}

/// Normalizes isolation strings:
/// - `reviewer` / `side` always run `shared-readonly`
/// - `readonly` -> `shared-readonly`
/// - `isolated` / `worktree` / default -> `worktree` in git repos, `isolated-dir` in non-git folders
/// - `isolated-dir` -> `isolated-dir`
/// - `shared` / `shared-rw` -> `shared-rw`
pub(super) fn normalize_isolation(
    raw: Option<&str>,
    role: &str,
    has_git_head: bool,
) -> &'static str {
    if matches!(role, "reviewer" | "side") {
        return "shared-readonly";
    }
    match raw.map(str::trim).unwrap_or_default() {
        "readonly" | "read-only" | "shared-readonly" => "shared-readonly",
        "isolated-dir" => "isolated-dir",
        "worktree" | "isolated" => {
            if has_git_head {
                "worktree"
            } else {
                "isolated-dir"
            }
        }
        "shared" | "shared-rw" => "shared-rw",
        _ => {
            if has_git_head {
                "worktree"
            } else {
                "isolated-dir"
            }
        }
    }
}

/// Generates a compact, human-editable structured handoff brief for `agent_id`.
pub(crate) fn build_handoff_brief(
    host: &mut Host,
    agent_id: &str,
    git_excerpt: Option<&str>,
    limit: usize,
) -> Result<Value, String> {
    build_context_brief_inner(host, agent_id, git_excerpt, limit, true)
}

/// Generates a compact portable parent context brief for `/btw` side chats when
/// native session forking is unavailable (or cross-provider). Includes parent
/// status, latest checklist (`todo`), touched files, recent turns, and a live
/// workspace git snapshot — without prompting the side chat to invoke shell CLIs.
pub(super) fn build_side_context_brief(
    host: &mut Host,
    agent_id: &str,
    git_snapshot: Option<&str>,
    limit: usize,
) -> Option<String> {
    build_context_brief_inner(host, agent_id, git_snapshot, limit, false)
        .ok()
        .and_then(|v| v["brief"].as_str().map(str::to_owned))
        .filter(|s| !s.trim().is_empty())
}

pub(super) fn build_context_brief_inner(
    host: &mut Host,
    agent_id: &str,
    git_excerpt: Option<&str>,
    limit: usize,
    handoff_footer: bool,
) -> Result<Value, String> {
    let record = host
        .state
        .agents
        .get(agent_id)
        .ok_or("Unknown agent")?
        .clone();
    let provider_name = record["provider"].as_str().unwrap_or_default().to_owned();
    let model_name = record["model"].as_str().unwrap_or_default().to_owned();
    let title = record["title"]
        .as_str()
        .unwrap_or("Conversation")
        .to_owned();
    let status = record["status"].as_str().unwrap_or("idle").to_owned();
    let active_subagents = super::active_workers_compaction_summary(&host.state, agent_id);
    let timeline = host.timeline(agent_id)?;

    let mut first_user = None;
    let mut latest_user = None;
    let mut turns = std::collections::VecDeque::with_capacity(9);
    let mut touched: Vec<String> = Vec::new();
    let mut latest_todos: Vec<(String, String)> = Vec::new();
    let mut turn_count: usize = 0;

    for item in timeline.items() {
        match item["type"].as_str() {
            Some("user_message") => {
                if matches!(
                    item["source"].as_str(),
                    Some("orchestration" | crate::limits::SOURCE)
                ) || item["orchestration"].is_object()
                {
                    continue;
                }
                let t = item["text"].as_str().unwrap_or_default().trim();
                if t.is_empty() {
                    continue;
                }
                turn_count += 1;
                first_user.get_or_insert(t);
                latest_user = Some(t);
                turns.push_back(("User", t));
            }
            Some("assistant_message") => {
                let t = item["text"].as_str().unwrap_or_default().trim();
                if t.is_empty() {
                    continue;
                }
                turns.push_back(("Assistant", t));
            }
            Some("tool_call") => {
                let dt = item["detail"]["type"].as_str().unwrap_or_default();
                if matches!(dt, "edit" | "write")
                    && let Some(fp) = item["detail"]["filePath"].as_str()
                    && !touched.iter().any(|p| p == fp)
                    && touched.len() < 40
                {
                    touched.push(fp.to_owned());
                }
            }
            Some("todo") => {
                if let Some(items) = item["items"].as_array() {
                    let parsed: Vec<(String, String)> = items
                        .iter()
                        .filter_map(|entry| {
                            let label = entry["text"].as_str()?.trim();
                            if label.is_empty() {
                                return None;
                            }
                            let st =
                                entry["status"]
                                    .as_str()
                                    .unwrap_or(if entry["completed"] == true {
                                        "completed"
                                    } else {
                                        "pending"
                                    });
                            Some((st.to_owned(), truncate_chars(label, 120)))
                        })
                        .take(16)
                        .collect();
                    if !parsed.is_empty() {
                        latest_todos = parsed;
                    }
                }
            }
            _ => {}
        }
        if turns.len() > 8 {
            turns.pop_front();
        }
    }

    let mut brief = String::new();
    if !handoff_footer {
        brief.push_str(&format!("## Parent Conversation Status\n{status}\n\n"));
    }
    let goal = truncate_chars(latest_user.unwrap_or(&title), 1200);
    brief.push_str(&format!("## Goal\n{goal}\n"));

    const ORIGINAL_BUDGET: usize = 500;
    let mut remaining = limit.saturating_sub(brief.chars().count()) / 2;
    let mut kept = Vec::new();
    let mut includes_first = false;
    for (who, body) in turns.iter().rev() {
        if *who == "User" && Some(*body) == latest_user {
            continue;
        }
        if remaining <= 24 {
            break;
        }
        if *who == "User" && Some(*body) == first_user {
            if body.chars().take(ORIGINAL_BUDGET).count() > remaining - 24 {
                continue;
            }
            includes_first = true;
        }
        let max = if *who == "User" { 1200 } else { 1800 };
        let body = truncate_chars(body, max.min(remaining - 24));
        let block = format!("**{who}**: {body}\n\n");
        remaining = remaining.saturating_sub(block.chars().count());
        kept.push(block);
    }
    if !kept.is_empty() {
        brief.push_str("\n## Recent Context\n");
        for block in kept.iter().rev() {
            brief.push_str(block);
        }
    }

    if !includes_first && let Some(original) = first_user.filter(|text| Some(*text) != latest_user)
    {
        brief.push_str("\n## Original request (background only)\n");
        brief.push_str(&truncate_chars(original, ORIGINAL_BUDGET));
        brief.push('\n');
    }

    if !handoff_footer && !latest_todos.is_empty() {
        brief.push_str("\n## Current Checklist\n");
        for (st, label) in &latest_todos {
            brief.push_str(&format!("- [{st}] {label}\n"));
        }
    }

    if !touched.is_empty() {
        brief.push_str("\n## Files Touched\n");
        for fp in &touched {
            brief.push_str(&format!("- `{fp}`\n"));
        }
    }

    if let Some(excerpt) = git_excerpt.map(str::trim).filter(|s| !s.is_empty()) {
        let heading = if handoff_footer {
            "Uncommitted Workspace Changes"
        } else {
            "Workspace Git Snapshot"
        };
        brief.push_str(&format!("\n## {heading}\n```\n"));
        brief.push_str(excerpt);
        brief.push_str("\n```\n");
    }

    if let Some(subagents) = active_subagents {
        brief.push('\n');
        brief.push_str(&subagents);
        brief.push('\n');
    }

    if handoff_footer {
        let from_label = if model_name.is_empty() {
            provider_name.clone()
        } else {
            format!("{provider_name} / {model_name}")
        };
        brief.push_str(&format!(
            "## Reference\nHanded off from `{from_label}` (conversation `{agent_id}`). Run `aries worker read {agent_id}` if you need earlier turns."
        ));
    }

    Ok(json!({
        "agentId": agent_id,
        "provider": provider_name,
        "model": record["model"],
        "turnCount": turn_count,
        "brief": brief.trim().chars().take(limit).collect::<String>(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn brief_prioritizes_the_latest_human_goal_and_recent_unicode_context() {
        let home = tempfile::tempdir().unwrap();
        let mut host = Host::new(home.path().to_owned(), State::default()).unwrap();
        host.state
            .agents
            .insert("parent".into(), json!({"id": "parent"}));
        for item in [
            json!({"type":"user_message","text":"Original request"}),
            json!({"type":"assistant_message","text":"前".repeat(160)}),
            json!({"type":"user_message","text":"改为只读审查"}),
            json!({"type":"user_message","source":"orchestration","text":"Worker result: callback"}),
            json!({"type":"user_message","source":"limit","text":"Continue"}),
            json!({"type":"assistant_message","text":"新".repeat(120)}),
        ] {
            host.append("parent", item).unwrap();
        }
        for footer in [true, false] {
            let prepared = build_context_brief_inner(
                &mut host,
                "parent",
                Some(&"large diff".repeat(500)),
                900,
                footer,
            )
            .unwrap();
            let brief = prepared["brief"].as_str().unwrap();
            assert_eq!(prepared["turnCount"], 2);
            assert!(brief.contains("## Goal\n改为只读审查"));
            assert_eq!(brief.matches("改为只读审查").count(), 1);
            assert_eq!(brief.matches("Original request").count(), 1);
            assert!(brief.contains(&"前".repeat(160)));
            assert!(brief.contains(&"新".repeat(120)));
            assert!(!brief.contains("callback") && !brief.contains("Continue"));
            assert!(brief.chars().count() <= 900);
        }
        let compact = build_handoff_brief(&mut host, "parent", None, 700).unwrap();
        let brief = compact["brief"].as_str().unwrap();
        assert!(brief.contains("Original request (background only)\nOriginal request\n"));
        assert!(!brief.contains("**User**:"));
        assert!(brief.chars().count() <= 700);
    }

    #[test]
    fn brief_retains_the_original_request_as_background_after_many_turns() {
        let home = tempfile::tempdir().unwrap();
        let mut host = Host::new(home.path().to_owned(), State::default()).unwrap();
        host.state
            .agents
            .insert("parent".into(), json!({"id":"parent"}));
        let mut say = |words: &str| {
            host.append("parent", json!({"type":"user_message","text":words}))
                .unwrap();
        };
        say("Investigate cache behavior");
        for count in 1..20 {
            say(&format!("Step {count}"));
        }
        say("继续，按之前方案");
        let prepared = build_handoff_brief(&mut host, "parent", None, 8000).unwrap();
        let brief = prepared["brief"].as_str().unwrap();
        assert!(brief.starts_with("## Goal\n继续，按之前方案"));
        assert!(brief.contains("Step 19"));
        assert!(brief.contains("Original request (background only)\nInvestigate cache behavior"));
        assert_eq!(brief.matches("Investigate cache behavior").count(), 1);
        assert_eq!(brief.matches("继续，按之前方案").count(), 1);
    }
}
