//! Lightweight cross-provider agent orchestration:
//! - Unified `lineage` on ordinary persisted `Agent` records (no parallel state machine)
//! - Seamless in-place provider handoff (`segments` + `handoff` timeline item) and clean-thread fork
//! - Supervised workers (`shared-readonly` for review/`/btw`, isolated `worktree` by default for writes)
//! - Coalesced parent Inbox with Cohort Barrier (`wakeGroupId`), Defer-not-Skip, `REVERSE_CHAT_FORBIDDEN`,
//!   causal depth cap, circuit breaker, unforgeable host envelopes, and whole-tree stop barrier.

use crate::{
    git,
    host::{self, Host, Shared, envelope},
    provider::{self, FailureKind, Outcome},
    state::{State, id},
};
use serde_json::{Value, json};
use std::{
    cmp::Reverse,
    fs,
    path::Path,
    time::{Duration, Instant},
};

/// Maximum causal delegation depth before requiring human continuation.
pub const MAX_DEPTH: u8 = 4;
/// Maximum workers allowed in one parallel wake group.
pub const MAX_WORKERS_PER_GROUP: usize = 4;
/// Consecutive failed delegated workers before tripping the parent circuit breaker.
pub const MAX_CONSECUTIVE_FAILURES: u64 = 3;
/// Maximum queued inbox deliveries retained per parent to bound state.json growth.
pub const MAX_INBOX_PER_PARENT: usize = 64;
/// Default character budget for a structured handoff brief.
pub const HANDOFF_BUDGET_CHARS: usize = 12_000;
/// Default per-worker turn timeout (30 minutes) to prevent cohort barrier deadlocks.
/// Set `config["orchestration"]["workerTimeoutSecs"]` or per-worker `timeoutSecs` to `0` to disable.
pub const DEFAULT_WORKER_TIMEOUT_SECS: u64 = 1_800;
/// Maximum durable items retained per collaboration board to bound state.json growth.
pub const MAX_BOARD_ITEMS: usize = 200;
/// Maximum inline UTF-8 content size accepted by `agent.board.publish.request` (2 MiB).
const MAX_BOARD_CONTENT_BYTES: usize = 2 * 1024 * 1024;
/// Maximum file size copied from a caller's workspace into the shared board (8 MiB).
const MAX_BOARD_SOURCE_BYTES: usize = 8 * 1024 * 1024;
/// Default byte cap when reading board items or worker artifact previews (64 KiB).
const DEFAULT_PREVIEW_MAX_BYTES: usize = 64 * 1024;
/// Maximum byte cap allowed when reading board items or worker artifact previews (256 KiB).
const MAX_PREVIEW_BYTES: usize = 256 * 1024;
/// Maximum number of attachments allowed on a single `agent.worker.spawn.request` `context`.
const MAX_CONTEXT_ATTACHMENTS: usize = 16;
/// Maximum bytes read per attached file or board item in spawn `context`.
const MAX_ATTACHED_FILE_BYTES: usize = 16 * 1024;
/// Maximum chars per attached message excerpt in spawn `context`.
const MAX_ATTACHED_MESSAGE_CHARS: usize = 12_000;
/// Maximum combined chars for composed `forkFallbackContext`.
const MAX_CONTEXT_TOTAL_CHARS: usize = 36_000;

const SKILL_CONTENT: &str = r#"---
name: aries-orchestration
description: Cross-provider multi-model collaboration via Aries (`aries_orch` MCP tool or local `aries` CLI). Prefer your provider's own native subagent, swarm, or workflow tools for same-provider parallel work; use Aries ONLY when collaborating across different providers, models, or accounts.
---

Prefer this provider's own native subagent, swarm, or workflow tools for intra-provider parallel work. Use Aries orchestration when a task benefits from collaborating with another provider, model, or account (second opinions, independent cross-checks, complementary capabilities, or cross-provider parallel tracks).

Use the `aries_orch` MCP tool when available, or fall back to the local `aries` CLI (`ARIES_AGENT_TOKEN` is already set in your environment):

- Discover ready providers, models, capabilities, and cached quota dynamically:
  MCP: `aries_orch` with `{"action": "targets"}`
  CLI: `aries delegate --list [--json]`
- Delegate asynchronously (never blocks; results arrive automatically in a coalesced follow-up turn for both `worker` and `reviewer` roles). Specify an explicit target (`provider` or `provider:model`) OR declarative routing (`route:different_provider`, `route:different_family`, `route:prefer_quota`, or a `route` object with `strategy`, `preferQuota`, `requireCapabilities`, `excludeProviders`, and opt-in `fallback`):
  MCP: `aries_orch` with `{"action": "delegate", "to": "<target|route:different_family+prefer_quota>", "route": {"strategy": "different_family", "preferQuota": true}, "prompt": "...", "role": "worker|reviewer", "isolation": "readonly|isolated|worktree|shared", "group": "<id>", "label": "<name>"}`
  CLI:
  `aries delegate (--to <provider|provider:model> | --route different_provider|different_family|any) [--prefer-quota] [--require CAP] [--fallback SPEC1,SPEC2] [--role worker|reviewer] [--isolation readonly|isolated|worktree|shared] [--context clean|brief|diff] [--attach FILE] [--notify|--no-notify] [--group <id>] [--label <name>] [--timeout <secs>] <<'EOF'`
  `<focused instructions>`
  `EOF`
- Inspect, follow up, read diffs/artifacts, or stop workers:
  MCP: `aries_orch` with `action: "status" | "send" | "read" | "diff" | "artifacts" | "cancel"`
  CLI:
  `aries worker status [id...]`
  `aries worker send <id> <<'EOF' ... EOF`
  `aries worker read <id> [--tail 20] [--full]`
  `aries worker diff <id> [--json]`
  `aries worker artifacts <id> [--path <rel>] [--json]`
  `aries worker cancel <id>`
- Share durable notes, reports, verdicts, or files on the conversation's Shared Board (zero truncation):
  MCP: `aries_orch` with `{"action": "board", "op": "list"|"read"|"publish", "itemId": "...", "title": "...", "kind": "note|file|diff|verdict", "prompt": "<content>", "path": "<sourcePath>"}`
  CLI:
  `aries board list [--json]`
  `aries board read <itemId> [--json]`
  `aries board publish --title "<title>" [--kind note|file|diff|verdict] [--summary "..."] [--file <path>] [content...]`

Defaults: `reviewer` runs `shared-readonly` (inspects the workspace safely without modifying files); `worker` defaults to `isolated` — an isolated git `worktree` inside git repositories (starting from a dirty-tree snapshot when uncommitted changes exist), or an isolated per-worker output directory (`isolated-dir`) in non-git folders so multiple workers can write concurrently without conflict. Never poll in a loop — finish your turn and wait for Aries to deliver coalesced worker results.
"#;

const CLAUDE_PLUGIN_MANIFEST: &str = r#"{
  "name": "aries-orchestration",
  "description": "Cross-provider multi-model collaboration via Aries (aries_orch MCP tool and local aries CLI).",
  "version": "1.0.0"
}
"#;

fn now() -> Value {
    json!(chrono::Utc::now().to_rfc3339())
}

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value[key]
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| format!("Missing {key}"))
}

fn truncate_chars(s: &str, max: usize) -> String {
    let mut out: String = s.chars().take(max).collect();
    if s.chars().count() > max {
        out.push('…');
    }
    out
}

fn is_safe_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

pub(crate) fn board_dir(home: &Path, board_id: &str) -> std::path::PathBuf {
    home.join("boards").join(board_id)
}

pub(crate) fn board_shared_dir(home: &Path, board_id: &str) -> std::path::PathBuf {
    board_dir(home, board_id).join("shared")
}

pub(crate) fn board_runs_dir(home: &Path, board_id: &str) -> std::path::PathBuf {
    board_dir(home, board_id).join("runs")
}

/// Returns `<home>/boards/<boardId>/shared` (canonicalized when available) ONLY
/// when a collaboration board already exists for `agent_id`'s root conversation.
/// Ordinary single-agent conversations return `None` with zero filesystem creation.
pub(crate) fn board_shared_dir_if_exists(
    home: &Path,
    state: &State,
    agent_id: &str,
) -> Option<String> {
    let board_id = root_of(state, agent_id);
    if !is_safe_id(&board_id) {
        return None;
    }
    let dir = board_shared_dir(home, &board_id);
    if state.boards.contains_key(&board_id) {
        let _ = fs::create_dir_all(&dir);
        let resolved = fs::canonicalize(&dir).unwrap_or(dir);
        return Some(resolved.display().to_string());
    }
    if dir.is_dir() {
        let resolved = fs::canonicalize(&dir).unwrap_or(dir);
        return Some(resolved.display().to_string());
    }
    None
}

/// Lazily initializes `<home>/boards/<boardId>/shared` and `state.boards[boardId]`.
fn ensure_board(
    host: &mut Host,
    board_id: &str,
    workspace_dir: &str,
) -> Result<std::path::PathBuf, String> {
    if !is_safe_id(board_id) {
        return Err("Invalid board id".into());
    }
    let shared = board_shared_dir(&host.home, board_id);
    fs::create_dir_all(&shared).map_err(|e| format!("Could not create board directory: {e}"))?;
    let canonical_shared = fs::canonicalize(&shared).unwrap_or(shared);
    if !host.state.boards.contains_key(board_id) {
        let ts = now();
        let board = json!({
            "id": board_id,
            "workspaceDir": workspace_dir,
            "createdAt": ts,
            "updatedAt": ts,
            "items": [],
        });
        host.state.boards.insert(board_id.to_owned(), board.clone());
        host.persist().map_err(|e| e.to_string())?;
        host.publish("board_update", json!({"kind": "upsert", "board": board}));
    }
    Ok(canonical_shared)
}

/// Permanently removes a board's metadata and `<home>/boards/<boardId>` folder
/// when its root conversation is permanently deleted. Returns `true` if a board
/// entry was removed from `state.boards`.
pub(crate) fn remove_board_for_root(home: &Path, state: &mut State, board_id: &str) -> bool {
    let existed = state.boards.remove(board_id).is_some();
    if is_safe_id(board_id) {
        let dir = board_dir(home, board_id);
        if dir.exists() {
            let _ = fs::remove_dir_all(&dir);
        }
    }
    existed
}

/// Removes ONLY `state.boards[board_id]` and `<home>/boards/<boardId>/shared`,
/// leaving `<home>/boards/<boardId>/runs/*` intact when surviving promoted
/// workers still reside under that board directory.
pub(crate) fn remove_board_shared_only(home: &Path, state: &mut State, board_id: &str) -> bool {
    let existed = state.boards.remove(board_id).is_some();
    if is_safe_id(board_id) {
        let shared = board_shared_dir(home, board_id);
        if shared.exists() {
            let _ = fs::remove_dir_all(&shared);
        }
    }
    existed
}

/// Safely removes an isolated non-git worker run directory ONLY if it lives
/// strictly under `<home>/boards/`.
pub(crate) fn remove_isolated_run_dir(home: &Path, run_dir: &str) {
    let trimmed = run_dir.trim();
    if trimmed.is_empty() {
        return;
    }
    let boards_root = fs::canonicalize(home.join("boards")).unwrap_or_else(|_| home.join("boards"));
    let target = Path::new(trimmed);
    let resolved = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    if resolved.starts_with(&boards_root) && resolved != boards_root && resolved.is_dir() {
        let _ = fs::remove_dir_all(&resolved);
    }
}

fn sanitize_board_filename(
    item_id: &str,
    title: &str,
    kind: &str,
    source_ext: Option<&str>,
) -> String {
    let short_id: String = item_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect();
    let slug_raw: String = title
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in slug_raw.chars() {
        if ch == '-' {
            if !slug.is_empty() && !prev_dash {
                slug.push('-');
            }
            prev_dash = true;
        } else {
            slug.push(ch);
            prev_dash = false;
        }
        if slug.len() >= 40 {
            break;
        }
    }
    let slug = slug.trim_matches('-');
    let slug = if slug.is_empty() { "item" } else { slug };
    let ext = source_ext
        .map(|e| e.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|e| !e.is_empty() && e.len() <= 12 && e.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or_else(|| match kind {
            "diff" => "diff".to_owned(),
            "file" => "txt".to_owned(),
            _ => "md".to_owned(),
        });
    if short_id.is_empty() {
        format!("{slug}.{ext}")
    } else {
        format!("{short_id}-{slug}.{ext}")
    }
}

/// Validates a relative file path (no `..`, no absolute root/prefix, no NUL).
fn validate_rel_path(raw: &str) -> Result<std::path::PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("Invalid file path".into());
    }
    let p = Path::new(trimmed);
    if p.is_absolute()
        || p.components().any(|c| {
            matches!(
                c,
                std::path::Component::ParentDir
                    | std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
            )
        })
    {
        return Err(format!("Path traversal not allowed: {raw}"));
    }
    let mut normalized = std::path::PathBuf::new();
    for comp in p.components() {
        if let std::path::Component::Normal(part) = comp {
            normalized.push(part);
        }
    }
    if normalized.as_os_str().is_empty() {
        return Err("Invalid file path".into());
    }
    Ok(normalized)
}

/// Scans an `isolated-dir` worker's `run_dir` (bounded to 200 files, depth 8,
/// skipping hidden entries and build/cache directories) and returns
/// `[{ relativePath, sizeBytes, modifiedAt }]`.
fn scan_run_dir_artifacts(run_dir: &Path) -> Vec<Value> {
    const MAX_FILES: usize = 200;
    const MAX_DEPTH: usize = 8;
    const SKIP_DIRS: &[&str] = &[
        "node_modules",
        "target",
        "__pycache__",
        "cache",
        "caches",
        "dist",
    ];
    let Ok(canon_root) = fs::canonicalize(run_dir) else {
        return Vec::new();
    };
    let mut results: Vec<(String, u64, String)> = Vec::new();
    let mut stack: Vec<(std::path::PathBuf, usize)> = vec![(canon_root.clone(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        if depth > MAX_DEPTH || results.len() >= MAX_FILES {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut children: Vec<fs::DirEntry> = entries.flatten().collect();
        children.sort_by_key(|e| e.file_name());
        for entry in children {
            if results.len() >= MAX_FILES {
                break;
            }
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str.starts_with('.') {
                continue;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                if SKIP_DIRS
                    .iter()
                    .any(|skip| name_str.eq_ignore_ascii_case(skip))
                {
                    continue;
                }
                if depth < MAX_DEPTH {
                    stack.push((path, depth + 1));
                }
            } else if meta.is_file() {
                let Ok(rel) = path.strip_prefix(&canon_root) else {
                    continue;
                };
                let rel_str = rel
                    .components()
                    .filter_map(|c| match c {
                        std::path::Component::Normal(p) => Some(p.to_string_lossy().into_owned()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("/");
                if rel_str.is_empty() {
                    continue;
                }
                let modified_at = meta
                    .modified()
                    .ok()
                    .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339())
                    .unwrap_or_else(|| chrono::Utc::now().to_rfc3339());
                results.push((rel_str, meta.len(), modified_at));
            }
        }
    }
    results.sort_by(|a, b| a.0.cmp(&b.0));
    results
        .into_iter()
        .map(|(relative_path, size_bytes, modified_at)| {
            json!({
                "relativePath": relative_path,
                "sizeBytes": size_bytes,
                "modifiedAt": modified_at,
            })
        })
        .collect()
}

/// Reads a bounded UTF-8 text preview from `file_path`, returning
/// `(content, truncated, is_binary, total_size_bytes)`.
fn read_bounded_preview(
    file_path: &Path,
    max_bytes: usize,
) -> Result<(String, bool, bool, u64), String> {
    use std::io::Read;
    let meta = fs::metadata(file_path).map_err(|e| format!("Could not read file: {e}"))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file".into());
    }
    let total_size = meta.len();
    let mut file = fs::File::open(file_path).map_err(|e| format!("Could not open file: {e}"))?;
    let mut buf = Vec::new();
    file.by_ref()
        .take((max_bytes + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Could not read file: {e}"))?;
    let truncated = buf.len() > max_bytes;
    if truncated {
        buf.truncate(max_bytes);
    }
    // Check for NUL bytes in prefix as a quick binary indicator.
    if buf.iter().take(8192).any(|&b| b == 0) {
        return Ok((String::new(), truncated, true, total_size));
    }
    match std::str::from_utf8(&buf) {
        Ok(s) => Ok((s.to_owned(), truncated, false, total_size)),
        Err(err) => {
            if truncated && err.error_len().is_none() {
                // Truncated mid-UTF-8 multi-byte char: keep the valid prefix cleanly.
                let valid = std::str::from_utf8(&buf[..err.valid_up_to()]).unwrap_or_default();
                Ok((valid.to_owned(), true, false, total_size))
            } else {
                Ok((String::new(), truncated, true, total_size))
            }
        }
    }
}

/// Lists all regular relative file paths inside an `isolated-dir` worker's
/// `run_dir` (without the 200-file UI preview cap) for accurate full-apply checks.
fn list_all_run_dir_relative_paths(run_dir: &Path) -> Vec<String> {
    const MAX_FILES: usize = 10_000;
    const MAX_DEPTH: usize = 12;
    const SKIP_DIRS: &[&str] = &[
        "node_modules",
        "target",
        "__pycache__",
        ".git",
        ".venv",
        "venv",
        "dist",
        "build",
    ];
    let Ok(canon_root) = fs::canonicalize(run_dir) else {
        return Vec::new();
    };
    let mut results: Vec<String> = Vec::new();
    let mut stack: Vec<(std::path::PathBuf, usize)> = vec![(canon_root.clone(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        if results.len() >= MAX_FILES {
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if results.len() >= MAX_FILES {
                break;
            }
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str.starts_with('.') {
                continue;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                if SKIP_DIRS
                    .iter()
                    .any(|skip| name_str.eq_ignore_ascii_case(skip))
                {
                    continue;
                }
                if depth < MAX_DEPTH {
                    stack.push((path, depth + 1));
                }
            } else if meta.is_file() {
                let Ok(rel) = path.strip_prefix(&canon_root) else {
                    continue;
                };
                let rel_str = rel
                    .components()
                    .filter_map(|c| match c {
                        std::path::Component::Normal(p) => Some(p.to_string_lossy().into_owned()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("/");
                if !rel_str.is_empty() {
                    results.push(rel_str);
                }
            }
        }
    }
    results.sort();
    results.dedup();
    results
}

/// Safely copies all or selected relative `paths` from an `isolated-dir` worker's
/// `run_dir` into `target_cwd`. Performs strict path-traversal & symlink-escape
/// rejection, pre-flight conflict checks, and atomic `persist_noclobber` when
/// `overwrite == false` so concurrent copies can never silently overwrite a file.
fn copy_isolated_dir_artifacts(
    run_dir: &Path,
    target_cwd: &Path,
    paths: Option<&[String]>,
    overwrite: bool,
) -> Result<Vec<String>, String> {
    let canon_run =
        fs::canonicalize(run_dir).map_err(|_| "Worker run directory no longer exists".to_owned())?;
    let canon_target = fs::canonicalize(target_cwd)
        .map_err(|_| "Target workspace directory no longer exists".to_owned())?;
    if !canon_target.is_dir() {
        return Err("Target workspace is not a directory".into());
    }

    let rel_paths: Vec<std::path::PathBuf> = match paths {
        Some(list) => {
            if list.is_empty() {
                return Err("No files selected to copy".into());
            }
            let mut out = Vec::with_capacity(list.len());
            for raw in list {
                let rel = validate_rel_path(raw)?;
                if !out.contains(&rel) {
                    out.push(rel);
                }
            }
            out
        }
        None => {
            let all = list_all_run_dir_relative_paths(&canon_run);
            if all.is_empty() {
                return Err("This worker has no produced files to copy".into());
            }
            all.into_iter()
                .map(|s| validate_rel_path(&s))
                .collect::<Result<Vec<_>, _>>()?
        }
    };

    // Pre-flight validation & conflict check BEFORE mutating target_cwd.
    struct CopyItem {
        dst: std::path::PathBuf,
        bytes: Vec<u8>,
        rel_unix: String,
        already_identical: bool,
    }
    let mut plan: Vec<CopyItem> = Vec::with_capacity(rel_paths.len());
    let mut conflicts: Vec<String> = Vec::new();
    for rel in &rel_paths {
        let src_raw = canon_run.join(rel);
        let src_meta = fs::symlink_metadata(&src_raw)
            .map_err(|_| format!("Artifact not found: {}", rel.display()))?;
        if src_meta.file_type().is_symlink() || !src_meta.is_file() {
            return Err(format!("Cannot copy non-regular file: {}", rel.display()));
        }
        let canon_src =
            fs::canonicalize(&src_raw).map_err(|e| format!("Invalid artifact path: {e}"))?;
        if !canon_src.starts_with(&canon_run) {
            return Err(format!("Path escapes worker run directory: {}", rel.display()));
        }

        // Verify no existing parent component under target_cwd is a symlink escaping target_cwd.
        let mut cur = canon_target.clone();
        if let Some(parent) = rel.parent() {
            for comp in parent.components() {
                if let std::path::Component::Normal(part) = comp {
                    cur.push(part);
                    if let Ok(meta) = fs::symlink_metadata(&cur) {
                        if meta.file_type().is_symlink() {
                            return Err(format!(
                                "Destination traverses symlink outside workspace: {}",
                                rel.display()
                            ));
                        }
                        if !meta.is_dir() {
                            return Err(format!(
                                "Destination parent is not a directory: {}",
                                rel.display()
                            ));
                        }
                    }
                }
            }
        }
        let dst = canon_target.join(rel);
        let rel_unix = rel
            .components()
            .filter_map(|c| match c {
                std::path::Component::Normal(p) => Some(p.to_string_lossy().into_owned()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("/");
        let bytes = fs::read(&canon_src).map_err(|e| format!("Could not read {rel_unix}: {e}"))?;
        let mut already_identical = false;
        if let Ok(dst_meta) = fs::symlink_metadata(&dst) {
            if dst_meta.file_type().is_symlink() || !dst_meta.is_file() {
                return Err(format!(
                    "Destination exists and is not a regular file: {rel_unix}"
                ));
            }
            if !overwrite {
                let same = fs::read(&dst).ok().as_deref() == Some(bytes.as_slice());
                if !same {
                    conflicts.push(rel_unix.clone());
                } else {
                    already_identical = true;
                }
            }
        }
        plan.push(CopyItem {
            dst,
            bytes,
            rel_unix,
            already_identical,
        });
    }

    if !conflicts.is_empty() {
        return Err(format!(
            "Workspace file(s) already exist with different contents (pass overwrite=true to replace): {}",
            conflicts.join(", ")
        ));
    }

    let mut copied = Vec::with_capacity(plan.len());
    let mut created_this_run: Vec<std::path::PathBuf> = Vec::new();
    let rollback = |created: &[std::path::PathBuf]| {
        for p in created {
            let _ = fs::remove_file(p);
        }
    };
    for item in plan {
        if !overwrite && item.already_identical {
            if fs::read(&item.dst).ok().as_deref() == Some(item.bytes.as_slice()) {
                copied.push(item.rel_unix);
                continue;
            }
            rollback(&created_this_run);
            return Err(format!(
                "Workspace file already exists with different contents (pass overwrite=true to replace): {}",
                item.rel_unix
            ));
        }
        let parent_dir = item.dst.parent().unwrap_or(&canon_target);
        fs::create_dir_all(parent_dir)
            .map_err(|e| format!("Could not create target directory: {e}"))?;
        let canon_parent = fs::canonicalize(parent_dir)
            .map_err(|e| format!("Could not resolve target directory: {e}"))?;
        if !canon_parent.starts_with(&canon_target) {
            rollback(&created_this_run);
            return Err(format!(
                "Destination traverses symlink outside workspace: {}",
                item.rel_unix
            ));
        }
        let mut tmp = tempfile::NamedTempFile::new_in(&canon_parent)
            .map_err(|e| format!("Could not stage copy for {}: {e}", item.rel_unix))?;
        use std::io::Write;
        if let Err(e) = tmp.write_all(&item.bytes) {
            rollback(&created_this_run);
            return Err(format!("Could not write {}: {e}", item.rel_unix));
        }
        if let Err(e) = tmp.as_file().sync_all() {
            rollback(&created_this_run);
            return Err(format!("Could not sync {}: {e}", item.rel_unix));
        }
        if overwrite {
            tmp.persist(&item.dst)
                .map_err(|e| format!("Could not place {}: {}", item.rel_unix, e.error))?;
            copied.push(item.rel_unix);
        } else {
            match tmp.persist_noclobber(&item.dst) {
                Ok(_) => {
                    created_this_run.push(item.dst);
                    copied.push(item.rel_unix);
                }
                Err(err) if err.error.kind() == std::io::ErrorKind::AlreadyExists => {
                    if fs::read(&item.dst).ok().as_deref() == Some(item.bytes.as_slice()) {
                        copied.push(item.rel_unix);
                    } else {
                        rollback(&created_this_run);
                        return Err(format!(
                            "Workspace file already exists with different contents (pass overwrite=true to replace): {}",
                            item.rel_unix
                        ));
                    }
                }
                Err(err) => {
                    rollback(&created_this_run);
                    return Err(format!("Could not place {}: {}", item.rel_unix, err.error));
                }
            }
        }
    }
    Ok(copied)
}

fn merge_applied_paths(existing: Option<&Value>, newly_applied: &[String]) -> Vec<String> {
    let mut merged: Vec<String> = existing
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    merged.extend(newly_applied.iter().cloned());
    merged.sort();
    merged.dedup();
    merged
}

/// Resolves the unified [`provider::AccessPolicy`] for `agent` from its
/// persisted `lineage` and `currentModeId`.
pub(crate) fn access_policy_for(
    home: &Path,
    config: &Value,
    state: &State,
    agent: &Value,
) -> provider::AccessPolicy {
    let Some(lineage) = agent.get("lineage").filter(|v| v.is_object()) else {
        return provider::AccessPolicy::Standard;
    };
    let is_supervised = lineage["visibility"].as_str() == Some("supervised")
        && lineage["role"].as_str() != Some("handoff")
        && agent["parentAgentId"].as_str().is_some();
    if !is_supervised {
        return provider::AccessPolicy::Standard;
    }
    let agent_id = agent["id"].as_str().unwrap_or_default();
    let isolation = lineage["isolation"].as_str().unwrap_or_default();
    let board_shared = (!agent_id.is_empty())
        .then(|| board_shared_dir_if_exists(home, state, agent_id))
        .flatten();
    let parent_cwd = agent["parentAgentId"]
        .as_str()
        .and_then(|pid| state.agents.get(pid))
        .and_then(|p| p["cwd"].as_str())
        .filter(|s| !s.is_empty());
    let prov = agent["provider"].as_str().unwrap_or_default();
    let fam = provider::family(prov, &config["providers"][prov]).unwrap_or(prov);
    let mode = agent["currentModeId"].as_str().unwrap_or_default();
    let autonomous = provider::mode_rank(fam, mode) >= 2;
    match isolation {
        "shared-readonly" => provider::AccessPolicy::ReadOnly,
        "worktree" => {
            let Some(wt_dir) = lineage["worktreeDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| agent["cwd"].as_str().filter(|s| !s.is_empty()))
            else {
                return provider::AccessPolicy::Standard;
            };
            let workspace_dir = lineage["workspaceDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| lineage["repoRoot"].as_str().filter(|s| !s.is_empty()))
                .or(parent_cwd)
                .unwrap_or(wt_dir)
                .to_owned();
            let git_dir = lineage["worktreeGitDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| provider::policy::resolve_worktree_git_dir(wt_dir));
            provider::AccessPolicy::IsolatedDir {
                run_dir: wt_dir.to_owned(),
                workspace_dir,
                board_shared_dir: board_shared,
                git_dir,
                autonomous,
            }
        }
        "isolated-dir" => {
            let Some(run_dir) = lineage["runDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| agent["cwd"].as_str().filter(|s| !s.is_empty()))
            else {
                return provider::AccessPolicy::Standard;
            };
            let workspace_dir = lineage["workspaceDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or(parent_cwd)
                .unwrap_or(run_dir)
                .to_owned();
            provider::AccessPolicy::IsolatedDir {
                run_dir: run_dir.to_owned(),
                workspace_dir,
                board_shared_dir: board_shared,
                git_dir: None,
                autonomous,
            }
        }
        "shared-rw" => {
            let Some(ws_dir) = agent["cwd"].as_str().filter(|s| !s.is_empty()) else {
                return provider::AccessPolicy::Standard;
            };
            provider::AccessPolicy::SharedWorkspace {
                workspace_dir: ws_dir.to_owned(),
            }
        }
        _ => provider::AccessPolicy::Standard,
    }
}

/// Host-level safety-net permission policy evaluator delegating directly to the
/// unified [`provider::policy`] engine (all 5 provider adapters evaluate the
/// exact same policy at the source before emitting `Event::Asked`).
pub(crate) fn auto_answer_permission(
    host: &Host,
    agent_id: &str,
    request: &Value,
) -> Option<Value> {
    auto_answer_permission_in(&host.home, &host.state, agent_id, request)
}

fn auto_answer_permission_in(
    home: &Path,
    state: &State,
    agent_id: &str,
    request: &Value,
) -> Option<Value> {
    let agent = state.agents.get(agent_id)?;
    let config = crate::config::read(home).unwrap_or(Value::Null);
    let prov = agent["provider"].as_str().unwrap_or_default();
    let family = provider::family(prov, &config["providers"][prov]).unwrap_or("claude");
    let mode = agent["currentModeId"].as_str().unwrap_or_default().to_owned();
    let cwd = agent["cwd"].as_str().unwrap_or_default().to_owned();
    let additional_directories = agent["additionalDirectories"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    let start = provider::Start {
        family,
        cwd,
        settings: Value::Null,
        session: None,
        model: None,
        thinking: None,
        mode,
        cost: 0.0,
        env: Vec::new(),
        plugins: Vec::new(),
        record: None,
        append_system_prompt: None,
        additional_directories,
        features: Value::Null,
        fork_from: None,
        fork_fallback_context: None,
        access_policy: access_policy_for(home, &config, state, agent),
        orchestration: provider::OrchestrationContext {
            can_orchestrate: can_orchestrate_in(Some(home), state, agent_id),
            aries_home: Some(home.to_path_buf()),
        },
    };
    let is_acp = matches!(family, "antigravity" | "grok" | "gemini");
    provider::policy::evaluate_asked(&start, request, is_acp).to_response()
}

/// Ensures the on-demand orchestration skill file exists under `<home>/skills/aries-orchestration/SKILL.md`.
pub(crate) fn ensure_skill(home: &Path) {
    let dir = home.join("skills").join("aries-orchestration");
    let file = dir.join("SKILL.md");
    if fs::read_to_string(&file).ok().as_deref() == Some(SKILL_CONTENT) {
        return;
    }
    if fs::create_dir_all(&dir).is_ok() {
        let _ = fs::write(&file, SKILL_CONTENT);
    }
}

/// Ensures a minimal Claude Code `--plugin-dir` bundle exists under
/// `<home>/orchestration-plugin` so Claude discovers `aries-orchestration`
/// natively as an on-demand skill and attaches the host-managed `aries_orch`
/// stdio MCP server via `.mcp.json` with zero extra system-prompt bloat.
pub(crate) fn ensure_claude_plugin(home: &Path) -> Option<std::path::PathBuf> {
    let root = home.join("orchestration-plugin");
    let manifest_dir = root.join(".claude-plugin");
    let manifest_file = manifest_dir.join("plugin.json");
    let skill_dir = root.join("skills").join("aries-orchestration");
    let skill_file = skill_dir.join("SKILL.md");
    let mcp_file = root.join(".mcp.json");
    if fs::read_to_string(&manifest_file).ok().as_deref() != Some(CLAUDE_PLUGIN_MANIFEST) {
        fs::create_dir_all(&manifest_dir).ok()?;
        fs::write(&manifest_file, CLAUDE_PLUGIN_MANIFEST).ok()?;
    }
    if fs::read_to_string(&skill_file).ok().as_deref() != Some(SKILL_CONTENT) {
        fs::create_dir_all(&skill_dir).ok()?;
        fs::write(&skill_file, SKILL_CONTENT).ok()?;
    }
    let aries_bin = {
        let candidate = home.join("bin").join("aries");
        #[cfg(unix)]
        {
            candidate
        }
        #[cfg(not(unix))]
        {
            if candidate.is_file() {
                candidate
            } else {
                std::env::current_exe().unwrap_or(candidate)
            }
        }
    };
    let mcp_content = format!(
        "{}\n",
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                "aries_orch": {
                    "command": aries_bin.display().to_string(),
                    "args": ["mcp-orch", "--home", home.display().to_string()],
                }
            }
        }))
        .ok()?
    );
    if fs::read_to_string(&mcp_file).ok().as_deref() != Some(mcp_content.as_str()) {
        fs::create_dir_all(&root).ok()?;
        fs::write(&mcp_file, &mcp_content).ok()?;
    }
    Some(root)
}

/// Whether `agent_id` is eligible to delegate child workers (not read-only
/// reviewer/side-chat, enabled by any owning automation's orchestration policy,
/// and below its effective causal depth cap).
pub(crate) fn can_orchestrate_in(home: Option<&Path>, state: &State, agent_id: &str) -> bool {
    let max_depth = match crate::schedule::orchestration_policy_in(home, state, agent_id) {
        Some(policy) => {
            if !policy.allow_orchestration || policy.max_workers == 0 {
                return false;
            }
            policy.max_depth.min(MAX_DEPTH)
        }
        None => MAX_DEPTH,
    };
    if depth_of(state, agent_id) >= max_depth {
        return false;
    }
    let Some(agent) = state.agents.get(agent_id) else {
        return false;
    };
    let role = agent.pointer("/lineage/role").and_then(Value::as_str);
    let isolation = agent.pointer("/lineage/isolation").and_then(Value::as_str);
    !matches!(role, Some("side" | "reviewer")) && isolation != Some("shared-readonly")
}

#[cfg(test)]
pub(crate) fn can_orchestrate(state: &State, agent_id: &str) -> bool {
    can_orchestrate_in(None, state, agent_id)
}

/// Ready, enabled provider IDs from `config` (for `--to` discovery).
pub(crate) fn ready_provider_ids(config: &Value) -> Vec<String> {
    provider::snapshot(config)["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| e["enabled"] == true && e["status"] == "ready")
        .filter_map(|e| e["provider"].as_str().map(str::to_owned))
        .collect()
}

/// Compact, cache-stable skill pointer appended to non-Claude providers' system
/// instructions so they discover `aries delegate` on demand without bloating
/// every turn's prompt.
pub(crate) fn system_prompt_hint(
    home: &Path,
    config: &Value,
    state: &State,
    agent_id: &str,
) -> Option<String> {
    if !can_orchestrate_in(Some(home), state, agent_id) {
        return None;
    }
    ensure_skill(home);
    let skill_path = home
        .join("skills")
        .join("aries-orchestration")
        .join("SKILL.md");
    let providers = ready_provider_ids(config);
    let targets = if providers.is_empty() {
        String::new()
    } else {
        format!(" Ready providers: {}.", providers.join(", "))
    };
    Some(format!(
        "Aries cross-provider orchestration (`{}`): Prefer this provider's native subagent/swarm/workflow tools for same-provider parallel work. ONLY when a task calls for collaborating with another provider, model, or account (second opinion, cross-check, or cross-provider delegation), read that file and use the `aries_orch` MCP tool (or `aries delegate` / `aries worker` CLI). Discover targets dynamically via `targets` / `aries delegate --list`.{}",
        skill_path.display(),
        targets
    ))
}

/// Ensures `agent` has a persistent, host-only opaque token for `aries` CLI delegation.
pub(crate) fn ensure_agent_token(agent: &mut Value) -> String {
    if let Some(existing) = agent["agentToken"].as_str().filter(|s| !s.is_empty()) {
        return existing.to_owned();
    }
    let token = id();
    agent["agentToken"] = json!(token);
    token
}

/// Strips host-private fields before publishing an agent record to clients.
pub(crate) fn strip_internal_fields(agent: &mut Value) {
    if let Some(obj) = agent.as_object_mut() {
        obj.remove("agentToken");
        obj.remove("pendingHandoff");
        obj.remove("forkFrom");
        obj.remove("forkFallbackContext");
        obj.remove("workerInstructions");
        obj.remove("timeoutBaseAt");
    }
}

/// Builds process environment variables for an agent session, combining automation
/// env (`schedule::environment`) with orchestration token & `<home>/bin` on `PATH`.
pub(crate) fn environment(host: &mut Host, agent_id: &str) -> Vec<(String, String)> {
    let orch_disabled =
        crate::schedule::orchestration_policy_in(Some(&host.home), &host.state, agent_id)
            .is_some_and(|p| !p.allow_orchestration);
    if !orch_disabled {
        ensure_skill(&host.home);
    }
    let mut env = {
        let Some(agent) = host.state.agents.get(agent_id) else {
            return Vec::new();
        };
        crate::schedule::environment(host, agent)
    };
    if orch_disabled {
        return env;
    }
    let token = {
        let Some(agent) = host.state.agents.get_mut(agent_id) else {
            return env;
        };
        let existed = agent["agentToken"].as_str().is_some_and(|s| !s.is_empty());
        let tok = ensure_agent_token(agent);
        if !existed {
            let _ = host.persist();
        }
        tok
    };
    let set_var = |env: &mut Vec<(String, String)>, key: &str, val: String| {
        if let Some((_, existing)) = env.iter_mut().find(|(k, _)| k == key) {
            *existing = val;
        } else {
            env.push((key.to_owned(), val));
        }
    };
    set_var(&mut env, "ARIES_AGENT_TOKEN", token);
    set_var(&mut env, "ARIES_AGENT_ID", agent_id.to_owned());
    set_var(
        &mut env,
        "ARIES_SERVICE_HOME",
        host.home.display().to_string(),
    );
    if let Ok(cfg) = crate::config::read(&host.home) {
        let ready = ready_provider_ids(&cfg);
        if !ready.is_empty() {
            set_var(&mut env, "ARIES_READY_PROVIDERS", ready.join(","));
        }
    }
    let bin = host.home.join("bin").display().to_string();
    let current_path = env
        .iter()
        .find(|(k, _)| k == "PATH")
        .map(|(_, v)| v.clone())
        .unwrap_or_else(|| std::env::var("PATH").unwrap_or_default());
    let has_bin = current_path.split(':').any(|part| part == bin);
    if !has_bin {
        let joined = if current_path.is_empty() {
            bin
        } else {
            format!("{bin}:{current_path}")
        };
        set_var(&mut env, "PATH", joined);
    }
    env
}

/// Root conversation id for `agent_id`.
pub(crate) fn root_of(state: &State, agent_id: &str) -> String {
    let mut cur = agent_id.to_owned();
    let mut steps = 0;
    while steps < 16 {
        let Some(record) = state.agents.get(&cur) else {
            break;
        };
        if let Some(root) = record.pointer("/lineage/rootAgentId").and_then(Value::as_str)
            && !root.is_empty()
        {
            return root.to_owned();
        }
        if let Some(parent) = record["parentAgentId"]
            .as_str()
            .or_else(|| record.pointer("/lineage/parentAgentId").and_then(Value::as_str))
            .filter(|p| !p.is_empty() && *p != cur)
        {
            cur = parent.to_owned();
            steps += 1;
            continue;
        }
        break;
    }
    cur
}

/// Causal delegation depth of `agent_id` (0 for user-started conversations).
pub(crate) fn depth_of(state: &State, agent_id: &str) -> u8 {
    if let Some(d) = state
        .agents
        .get(agent_id)
        .and_then(|a| a.pointer("/lineage/depth"))
        .and_then(Value::as_u64)
    {
        return d.min(255) as u8;
    }
    let mut depth: u8 = 0;
    let mut cur = agent_id.to_owned();
    while depth < 16 {
        let Some(parent) = state
            .agents
            .get(&cur)
            .and_then(|a| a["parentAgentId"].as_str())
            .filter(|p| !p.is_empty() && *p != cur)
        else {
            break;
        };
        depth += 1;
        cur = parent.to_owned();
    }
    depth
}

/// Checks if `candidate_ancestor` is an ancestor of `agent_id` (or equal).
fn is_ancestor(state: &State, agent_id: &str, candidate_ancestor: &str) -> bool {
    let mut cur = agent_id.to_owned();
    for _ in 0..16 {
        if cur == candidate_ancestor {
            return true;
        }
        let Some(parent) = state
            .agents
            .get(&cur)
            .and_then(|a| {
                a["parentAgentId"]
                    .as_str()
                    .or_else(|| a.pointer("/lineage/parentAgentId").and_then(Value::as_str))
            })
            .filter(|p| !p.is_empty() && *p != cur)
        else {
            break;
        };
        cur = parent.to_owned();
    }
    false
}

/// Finds the active (non-archived) agent owning `token`.
fn agent_by_token(state: &State, token: &str) -> Result<String, String> {
    if token.trim().is_empty() {
        return Err("Missing agent token".into());
    }
    state
        .agents
        .iter()
        .find(|(_, a)| a["archivedAt"].is_null() && a["agentToken"].as_str() == Some(token))
        .map(|(id, _)| id.clone())
        .ok_or_else(|| "Unknown or inactive agent token".into())
}

fn normalize_target_tokens(s: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    for ch in s.chars() {
        if ch.is_ascii_alphanumeric() {
            cur.push(ch.to_ascii_lowercase());
        } else if !cur.is_empty() {
            tokens.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }
    tokens
}

fn score_model_match(wanted: &str, model: &Value) -> Option<(u8, u8, Reverse<usize>)> {
    let w = wanted.trim();
    if w.is_empty() {
        return None;
    }
    let id = model["id"].as_str().unwrap_or_default();
    let label = model["label"].as_str().unwrap_or_default();
    if id.is_empty() && label.is_empty() {
        return None;
    }
    let id_suffix = id.rsplit('/').next().unwrap_or(id);
    let w_low = w.to_ascii_lowercase();
    let id_low = id.to_ascii_lowercase();
    let label_low = label.to_ascii_lowercase();
    let w_tokens = normalize_target_tokens(w);
    let w_norm = w_tokens.join(" ");
    let id_tokens = normalize_target_tokens(id);
    let id_norm = id_tokens.join(" ");
    let suffix_tokens = normalize_target_tokens(id_suffix);
    let suffix_norm = suffix_tokens.join(" ");
    let label_tokens = normalize_target_tokens(label);
    let label_norm = label_tokens.join(" ");

    let tier = if id_low == w_low || label_low == w_low {
        100
    } else if id_suffix.eq_ignore_ascii_case(w) {
        90
    } else if !w_norm.is_empty()
        && (id_norm == w_norm || suffix_norm == w_norm || label_norm == w_norm)
    {
        80
    } else if !w_tokens.is_empty()
        && (w_tokens.iter().all(|t| suffix_tokens.contains(t))
            || w_tokens.iter().all(|t| label_tokens.contains(t)))
    {
        70
    } else if !w_tokens.is_empty() && w_tokens.iter().all(|t| id_tokens.contains(t)) {
        60
    } else if !w_norm.is_empty() && (id_norm.contains(&w_norm) || label_norm.contains(&w_norm)) {
        50
    } else if id_low.contains(&w_low) || label_low.contains(&w_low) {
        40
    } else {
        return None;
    };

    let is_default = u8::from(model["isDefault"] == true);
    Some((tier, is_default, Reverse(id.len())))
}

/// Lists enabled providers and their discovered models, capabilities, sign-in
/// state, and any already-cached quota snapshot (non-blocking; never spawns CLIs).
pub(crate) fn list_targets(config: &Value) -> Value {
    let snapshot = provider::snapshot(config);
    let entries: Vec<Value> = snapshot["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| e["enabled"] != false)
        .map(|e| {
            let prov = e["provider"].as_str().unwrap_or_default();
            let models: Vec<Value> = e["models"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|m| {
                    json!({
                        "id": m["id"],
                        "label": m["label"],
                        "isDefault": m["isDefault"] == true,
                    })
                })
                .collect();
            let mut item = json!({
                "provider": e["provider"],
                "label": e["label"],
                "family": e["family"],
                "enabled": e["enabled"] == true,
                "status": e["status"],
                "signedIn": e["signedIn"] == true,
                "models": models,
                "capabilities": e["capabilities"],
            });
            if let Some(quota) = crate::account::cached_quota(prov) {
                item["quota"] = quota;
            }
            item
        })
        .collect();
    json!({ "providers": entries })
}

fn pick_entry_model(entry: &Value, wanted: Option<&str>) -> Option<String> {
    let models = entry["models"].as_array();
    if let Some(w) = wanted.map(str::trim).filter(|s| !s.is_empty()) {
        let best = models
            .into_iter()
            .flatten()
            .filter_map(|m| {
                let score = score_model_match(w, m)?;
                let id = m["id"].as_str()?;
                Some((score, id.to_owned()))
            })
            .max_by_key(|(score, _)| *score);
        if let Some((_, id)) = best {
            return Some(id);
        }
        return Some(w.to_owned());
    }
    models
        .and_then(|list| {
            list.iter()
                .find(|m| m["isDefault"] == true)
                .or_else(|| list.first())
        })
        .and_then(|m| m["id"].as_str())
        .map(str::to_owned)
}

fn provider_display_label(entry: &Value, prov: &str) -> String {
    if let Some(label) = entry["label"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        return label.to_owned();
    }
    let mut chars = prov.chars();
    match chars.next() {
        None => String::new(),
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
    }
}

/// Resolves a target spec (`provider`, `provider:model`, or model name) against `config`.
pub(crate) fn resolve_target(
    config: &Value,
    spec: &str,
) -> Result<(String, &'static str, Option<String>), String> {
    let spec = spec.trim();
    if spec.is_empty() {
        return Err("Target provider or model is required".into());
    }
    let snapshot = provider::snapshot(config);
    let entries = snapshot["entries"].as_array().cloned().unwrap_or_default();

    if let Some((prov_raw, model_raw)) = spec.split_once(':') {
        let prov = prov_raw.trim();
        let settings = &config["providers"][prov];
        if settings["enabled"] == false {
            return Err(format!("Provider '{prov}' is disabled"));
        }
        let family = provider::family(prov, settings)
            .ok_or_else(|| format!("Unknown provider '{prov}'"))?;
        let entry = entries
            .iter()
            .find(|e| e["provider"].as_str() == Some(prov))
            .cloned()
            .unwrap_or(Value::Null);
        let model = pick_entry_model(&entry, Some(model_raw));
        return Ok((prov.to_owned(), family, model));
    }

    // 1. Direct provider id match
    let settings = &config["providers"][spec];
    if let Some(family) = provider::family(spec, settings) {
        if settings["enabled"] == false {
            return Err(format!("Provider '{spec}' is disabled"));
        }
        let entry = entries
            .iter()
            .find(|e| e["provider"].as_str() == Some(spec))
            .cloned()
            .unwrap_or(Value::Null);
        return Ok((spec.to_owned(), family, pick_entry_model(&entry, None)));
    }

    // 2. Provider label exact match (prefer ready providers)
    let mut label_hit: Option<(u8, String, &'static str, Option<String>)> = None;
    for entry in &entries {
        if entry["enabled"] == false {
            continue;
        }
        let Some(prov) = entry["provider"].as_str() else {
            continue;
        };
        let Some(family) = provider::family(prov, &config["providers"][prov]) else {
            continue;
        };
        if entry["label"]
            .as_str()
            .is_some_and(|l| l.eq_ignore_ascii_case(spec))
        {
            let ready = u8::from(entry["status"] == "ready");
            if label_hit.as_ref().is_none_or(|(r, ..)| ready > *r) {
                label_hit = Some((ready, prov.to_owned(), family, pick_entry_model(entry, None)));
            }
        }
    }
    if let Some((_, prov, family, model)) = label_hit {
        return Ok((prov, family, model));
    }

    // 3. Best scored model match across enabled providers (ready providers first).
    let mut best_model: Option<((u8, u8, u8, Reverse<usize>), String, &'static str, String)> = None;
    for entry in &entries {
        if entry["enabled"] == false {
            continue;
        }
        let Some(prov) = entry["provider"].as_str() else {
            continue;
        };
        let Some(family) = provider::family(prov, &config["providers"][prov]) else {
            continue;
        };
        let ready = u8::from(entry["status"] == "ready");
        for m in entry["models"].as_array().into_iter().flatten() {
            let Some((tier, is_default, rev_len)) = score_model_match(spec, m) else {
                continue;
            };
            let Some(model_id) = m["id"].as_str() else {
                continue;
            };
            let key = (ready, tier, is_default, rev_len);
            if best_model.as_ref().is_none_or(|(k, ..)| key > *k) {
                best_model = Some((key, prov.to_owned(), family, model_id.to_owned()));
            }
        }
    }
    if let Some((_, prov, family, model)) = best_model {
        return Ok((prov, family, Some(model)));
    }

    let available: Vec<String> = entries
        .iter()
        .filter(|e| e["enabled"] != false && e["status"] == "ready")
        .filter_map(|e| {
            let prov = e["provider"].as_str()?;
            let sample: Vec<&str> = e["models"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|m| m["id"].as_str())
                .take(3)
                .collect();
            Some(if sample.is_empty() {
                prov.to_owned()
            } else {
                format!("{prov} ({})", sample.join(", "))
            })
        })
        .collect();
    Err(format!(
        "Could not resolve target '{spec}'. Ready providers: {}. Run `aries delegate --list` for all available targets.",
        if available.is_empty() {
            "none".to_owned()
        } else {
            available.join("; ")
        }
    ))
}

/// Declarative Meta-Router specification (zero vendor hardcoding).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RouteSpec {
    /// `"any"` | `"different_provider"` | `"different_family"`
    pub strategy: String,
    pub prefer_quota: bool,
    pub require_capabilities: Vec<String>,
    pub exclude_providers: Vec<String>,
    /// Strictly opt-in ordered fallback target specs (`provider` or `provider:model`).
    pub fallback: Vec<String>,
}

impl Default for RouteSpec {
    fn default() -> Self {
        Self {
            strategy: "any".to_owned(),
            prefer_quota: false,
            require_capabilities: Vec::new(),
            exclude_providers: Vec::new(),
            fallback: Vec::new(),
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct RouteCandidate {
    pub provider: String,
    pub family: &'static str,
    pub label: String,
    pub model: Option<String>,
    pub signed_in: bool,
    pub remaining_quota_pct: Option<f64>,
    pub eligible: bool,
    pub excluded_reason: Option<String>,
}

impl RouteCandidate {
    fn to_json(&self) -> Value {
        let mut obj = json!({
            "provider": self.provider,
            "family": self.family,
            "label": self.label,
            "model": self.model,
            "signedIn": self.signed_in,
            "eligible": self.eligible,
        });
        if let Some(pct) = self.remaining_quota_pct {
            obj["remainingQuotaPct"] = json!((pct * 10.0).round() / 10.0);
        }
        if let Some(ref reason) = self.excluded_reason {
            obj["excludedReason"] = json!(reason);
        }
        obj
    }
}

#[derive(Clone, Debug)]
pub(crate) struct RouteResolution {
    pub provider: String,
    pub family: &'static str,
    pub label: String,
    pub model: Option<String>,
    pub reason: String,
    pub used_fallback: bool,
    pub candidates: Vec<RouteCandidate>,
}

impl RouteResolution {
    fn to_json(&self) -> Value {
        json!({
            "provider": self.provider,
            "family": self.family,
            "label": self.label,
            "model": self.model,
            "reason": self.reason,
            "usedFallback": self.used_fallback,
            "candidates": self.candidates.iter().map(RouteCandidate::to_json).collect::<Vec<_>>(),
        })
    }
}

fn validate_route_strategy(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    match s {
        "" | "any" => Ok("any".to_owned()),
        "different_provider" | "different_family" => Ok(s.to_owned()),
        other => Err(format!(
            "Unsupported route strategy '{other}' (expected 'any', 'different_provider', or 'different_family')"
        )),
    }
}

fn string_list_field(val: &Value, key: &str, alt_key: Option<&str>) -> Vec<String> {
    let arr = val
        .get(key)
        .filter(|v| v.is_array())
        .or_else(|| alt_key.and_then(|k| val.get(k)).filter(|v| v.is_array()))
        .and_then(Value::as_array);
    arr.into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

pub(crate) fn parse_route_spec(val: &Value) -> Result<RouteSpec, String> {
    if val.is_null() {
        return Ok(RouteSpec::default());
    }
    if !val.is_object() {
        return Err("Invalid route: expected object".into());
    }
    let strategy = match val["strategy"].as_str() {
        Some(s) => validate_route_strategy(s)?,
        None => "any".to_owned(),
    };
    let prefer_quota = val["preferQuota"]
        .as_bool()
        .or_else(|| val["prefer_quota"].as_bool())
        .unwrap_or(false);
    let require_capabilities =
        string_list_field(val, "requireCapabilities", Some("require_capabilities"));
    let exclude_providers = string_list_field(val, "excludeProviders", Some("exclude_providers"));
    let fallback = string_list_field(val, "fallback", None);
    Ok(RouteSpec {
        strategy,
        prefer_quota,
        require_capabilities,
        exclude_providers,
        fallback,
    })
}

/// Parses compact MCP/CLI `to` shorthand such as:
/// - `route:different_provider`
/// - `route:different_family`
/// - `route:prefer_quota`
/// - `route:different_family+prefer_quota`
/// - `route:different_provider,cap:enforcesReadOnly,fallback:codex`
pub(crate) fn parse_route_shorthand(raw: &str) -> Result<Option<RouteSpec>, String> {
    let trimmed = raw.trim();
    let Some(body) = trimmed.strip_prefix("route:") else {
        return Ok(None);
    };
    let body = body.trim();
    if body.is_empty() {
        return Err(
            "Route shorthand requires a directive (e.g. route:different_provider, route:different_family, route:prefer_quota)"
                .into(),
        );
    }
    let mut spec = RouteSpec::default();
    for tok in body
        .split(['+', ','])
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(cap) = tok.strip_prefix("cap:") {
            let cap = cap.trim();
            if cap.is_empty() {
                return Err("Empty capability name in route shorthand".into());
            }
            spec.require_capabilities.push(cap.to_owned());
        } else if let Some(excl) = tok.strip_prefix("exclude:") {
            let excl = excl.trim();
            if !excl.is_empty() {
                spec.exclude_providers.push(excl.to_owned());
            }
        } else if let Some(fb) = tok.strip_prefix("fallback:") {
            let fb = fb.trim();
            if !fb.is_empty() {
                spec.fallback.push(fb.to_owned());
            }
        } else {
            match tok {
                "different_provider" | "different_family" | "any" => {
                    spec.strategy = tok.to_owned();
                }
                "prefer_quota" | "quota" => {
                    spec.prefer_quota = true;
                }
                other => {
                    return Err(format!("Unsupported route shorthand token '{other}'"));
                }
            }
        }
    }
    Ok(Some(spec))
}

fn merge_route_specs(mut base: RouteSpec, extra: &Value) -> Result<RouteSpec, String> {
    if extra.is_null() {
        return Ok(base);
    }
    let parsed = parse_route_spec(extra)?;
    if extra["strategy"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty())
    {
        base.strategy = parsed.strategy;
    }
    if parsed.prefer_quota {
        base.prefer_quota = true;
    }
    for cap in parsed.require_capabilities {
        if !base.require_capabilities.contains(&cap) {
            base.require_capabilities.push(cap);
        }
    }
    for excl in parsed.exclude_providers {
        if !base.exclude_providers.contains(&excl) {
            base.exclude_providers.push(excl);
        }
    }
    for fb in parsed.fallback {
        if !base.fallback.contains(&fb) {
            base.fallback.push(fb);
        }
    }
    Ok(base)
}

/// Minimum remaining quota percentage across all cached usage windows (`0.0..=100.0`).
fn min_remaining_quota_pct(quota: &Value) -> Option<f64> {
    let windows = quota["windows"].as_array()?;
    let mut min_rem: Option<f64> = None;
    for w in windows {
        if let Some(used) = w["usedPct"].as_f64().filter(|v| v.is_finite()) {
            let rem = (100.0 - used).clamp(0.0, 100.0);
            min_rem = Some(match min_rem {
                Some(cur) => cur.min(rem),
                None => rem,
            });
        }
    }
    min_rem
}

fn resolve_explicit_fallbacks(
    config: &Value,
    entries: &[Value],
    fallbacks: &[String],
) -> Option<(String, &'static str, String, Option<String>, String)> {
    for fb_spec in fallbacks {
        let Ok((prov, family, model)) = resolve_target(config, fb_spec) else {
            continue;
        };
        let Some(entry) = entries.iter().find(|e| e["provider"].as_str() == Some(prov.as_str())) else {
            continue;
        };
        if entry["enabled"] == false || entry["status"] != "ready" {
            continue;
        }
        let label = provider_display_label(entry, &prov);
        return Some((prov, family, label, model, fb_spec.clone()));
    }
    None
}

/// Pure, deterministic Meta-Router with injectable quota lookup for testing.
///
/// - Zero hardcoded vendor or model names: discovers all enabled ready entries
///   from `provider::snapshot(config)` (including custom `extends` accounts).
/// - Prefers signed-in candidates over unsigned candidates.
/// - When `prefer_quota` is true, ranks by highest minimum remaining percentage
///   across windows; providers without cached quota rank neutrally at 50% so
///   they are neither penalized behind exhausted accounts nor preferred over
///   verified high-headroom accounts.
/// - NEVER silently falls back unless `route_spec.fallback` is explicitly set.
pub(crate) fn resolve_route_with_quota<F>(
    config: &Value,
    caller_provider: Option<&str>,
    route_spec: &RouteSpec,
    quota_of: F,
) -> Result<RouteResolution, String>
where
    F: Fn(&str) -> Option<Value>,
{
    let strategy = validate_route_strategy(&route_spec.strategy)?;
    let snapshot = provider::snapshot(config);
    let entries = snapshot["entries"].as_array().cloned().unwrap_or_default();
    let caller_prov = caller_provider.map(str::trim).filter(|s| !s.is_empty());
    let caller_family = caller_prov.and_then(|cp| provider::family(cp, &config["providers"][cp]));

    let mut candidates: Vec<RouteCandidate> = Vec::new();
    for entry in &entries {
        let Some(prov) = entry["provider"].as_str() else {
            continue;
        };
        let Some(fam) = provider::family(prov, &config["providers"][prov]) else {
            continue;
        };
        let label = provider_display_label(entry, prov);
        let model = pick_entry_model(entry, None);
        let signed_in = entry["signedIn"] == true;
        let enabled = entry["enabled"] != false;
        let ready = entry["status"] == "ready";
        let remaining_quota_pct = if enabled && ready {
            quota_of(prov).as_ref().and_then(min_remaining_quota_pct)
        } else {
            None
        };

        let excluded_reason = if !enabled {
            Some("disabled".to_owned())
        } else if !ready {
            Some("unavailable".to_owned())
        } else if route_spec.exclude_providers.iter().any(|ex| ex == prov) {
            Some("excluded".to_owned())
        } else if strategy == "different_provider" && caller_prov == Some(prov) {
            Some("same provider as caller".to_owned())
        } else if strategy == "different_family"
            && (caller_family == Some(fam) || caller_prov == Some(prov))
        {
            Some("same family as caller".to_owned())
        } else {
            let caps = &entry["capabilities"];
            let missing: Vec<&str> = route_spec
                .require_capabilities
                .iter()
                .map(String::as_str)
                .filter(|cap| caps[*cap] != true)
                .collect();
            if !missing.is_empty() {
                Some(format!("missing capability: {}", missing.join(", ")))
            } else {
                None
            }
        };

        candidates.push(RouteCandidate {
            provider: prov.to_owned(),
            family: fam,
            label,
            model,
            signed_in,
            remaining_quota_pct,
            eligible: excluded_reason.is_none(),
            excluded_reason,
        });
    }

    let best_idx = candidates
        .iter()
        .enumerate()
        .filter(|(_, c)| c.eligible)
        .max_by(|(_, a), (_, b)| {
            let signed_cmp = a.signed_in.cmp(&b.signed_in);
            if signed_cmp != std::cmp::Ordering::Equal {
                return signed_cmp;
            }
            if route_spec.prefer_quota {
                // Neutral 50% score (5000 basis points) for providers without cached quota so
                // they are neither starved behind exhausted accounts nor ranked above high-headroom ones.
                let score_of = |c: &RouteCandidate| -> (i64, u8) {
                    match c.remaining_quota_pct {
                        Some(pct) => ((pct * 100.0).round() as i64, 1),
                        None => (5_000, 0),
                    }
                };
                let quota_cmp = score_of(a).cmp(&score_of(b));
                if quota_cmp != std::cmp::Ordering::Equal {
                    return quota_cmp;
                }
            }
            // Deterministic tiebreaker: lexicographically first provider id wins.
            b.provider.cmp(&a.provider)
        })
        .map(|(idx, _)| idx);

    if let Some(idx) = best_idx {
        let winner = &candidates[idx];
        let mut parts: Vec<String> = Vec::new();
        if strategy != "any" {
            parts.push(strategy);
        }
        if route_spec.prefer_quota {
            match winner.remaining_quota_pct {
                Some(pct) => {
                    parts.push(format!("highest remaining quota ({}%)", pct.round() as i64))
                }
                None => parts.push("neutral quota (no cached usage)".to_owned()),
            }
        }
        if !route_spec.require_capabilities.is_empty() {
            parts.push(format!(
                "requires {}",
                route_spec.require_capabilities.join(", ")
            ));
        }
        if parts.is_empty() {
            parts.push(if winner.signed_in {
                "ready · signed in".to_owned()
            } else {
                "ready".to_owned()
            });
        }
        return Ok(RouteResolution {
            provider: winner.provider.clone(),
            family: winner.family,
            label: winner.label.clone(),
            model: winner.model.clone(),
            reason: parts.join(" · "),
            used_fallback: false,
            candidates,
        });
    }

    // Opt-in ONLY fallback: never silently degrade when `fallback` is empty.
    if !route_spec.fallback.is_empty() {
        if let Some((prov, family, label, model, fb_spec)) =
            resolve_explicit_fallbacks(config, &entries, &route_spec.fallback)
        {
            return Ok(RouteResolution {
                provider: prov,
                family,
                label,
                model,
                reason: format!("fallback ({fb_spec}) · no primary route match"),
                used_fallback: true,
                candidates,
            });
        }
        return Err(format!(
            "No ready provider matched route (strategy='{strategy}') and all explicit fallbacks ({}) were unavailable",
            route_spec.fallback.join(", ")
        ));
    }

    let ready_names: Vec<&str> = entries
        .iter()
        .filter(|e| e["enabled"] != false && e["status"] == "ready")
        .filter_map(|e| e["provider"].as_str())
        .collect();
    Err(format!(
        "No ready provider matched route (strategy='{strategy}'{}). Ready providers: {}",
        if route_spec.require_capabilities.is_empty() {
            String::new()
        } else {
            format!(", requireCapabilities=[{}]", route_spec.require_capabilities.join(", "))
        },
        if ready_names.is_empty() {
            "none".to_owned()
        } else {
            ready_names.join(", ")
        }
    ))
}

/// Pure, deterministic Meta-Router wired to `account::cached_quota`.
pub(crate) fn resolve_route(
    config: &Value,
    caller_provider: Option<&str>,
    route_spec: &Value,
) -> Result<RouteResolution, String> {
    let parsed = parse_route_spec(route_spec)?;
    resolve_route_with_quota(config, caller_provider, &parsed, crate::account::cached_quota)
}

/// Resolves an explicit `to`, a `route:...` shorthand, a `route` object, or
/// `to` + opt-in `route.fallback`.
/// Returns `(provider, family, label, model, route_reason, used_fallback, candidates)`.
fn resolve_target_or_route_with_quota<F>(
    config: &Value,
    caller_provider: Option<&str>,
    to: Option<&str>,
    route_val: Option<&Value>,
    quota_of: F,
) -> Result<(String, &'static str, String, Option<String>, Option<String>, bool, Vec<RouteCandidate>), String>
where
    F: Fn(&str) -> Option<Value>,
{
    let trimmed_to = to.map(str::trim).filter(|s| !s.is_empty());
    let route_obj = route_val.filter(|v| !v.is_null());

    // 1. Compact `route:...` shorthand in `to` (optionally merged with `route` object).
    if let Some(spec_str) = trimmed_to
        && let Some(shorthand) = parse_route_shorthand(spec_str)?
    {
        let merged = match route_obj {
            Some(v) => merge_route_specs(shorthand, v)?,
            None => shorthand,
        };
        let res = resolve_route_with_quota(config, caller_provider, &merged, quota_of)?;
        return Ok((
            res.provider,
            res.family,
            res.label,
            res.model,
            Some(res.reason),
            res.used_fallback,
            res.candidates,
        ));
    }

    // 2. Pure declarative `route` (no explicit `to`).
    if trimmed_to.is_none()
        && let Some(v) = route_obj
    {
        let parsed = parse_route_spec(v)?;
        let res = resolve_route_with_quota(config, caller_provider, &parsed, quota_of)?;
        return Ok((
            res.provider,
            res.family,
            res.label,
            res.model,
            Some(res.reason),
            res.used_fallback,
            res.candidates,
        ));
    }

    // 3. Explicit `to`, optionally paired with opt-in `route.fallback`.
    let explicit_spec = trimmed_to
        .or_else(|| caller_provider.map(str::trim).filter(|s| !s.is_empty()))
        .ok_or_else(|| "Target provider or route is required".to_owned())?;
    let fallbacks = match route_obj {
        Some(v) => parse_route_spec(v)?.fallback,
        None => Vec::new(),
    };
    let snapshot = provider::snapshot(config);
    let entries = snapshot["entries"].as_array().cloned().unwrap_or_default();

    if fallbacks.is_empty() {
        let (prov, family, model) = resolve_target(config, explicit_spec)?;
        let entry = entries
            .iter()
            .find(|e| e["provider"].as_str() == Some(prov.as_str()))
            .cloned()
            .unwrap_or(Value::Null);
        let label = provider_display_label(&entry, &prov);
        return Ok((prov, family, label, model, None, false, Vec::new()));
    }

    // When explicit `fallback` is provided, verify primary resolves AND is ready/enabled.
    let primary_ready = match resolve_target(config, explicit_spec) {
        Ok((prov, family, model)) => {
            let entry = entries
                .iter()
                .find(|e| e["provider"].as_str() == Some(prov.as_str()));
            if let Some(entry) = entry
                && entry["enabled"] != false
                && entry["status"] == "ready"
            {
                let label = provider_display_label(entry, &prov);
                Some((prov, family, label, model))
            } else {
                None
            }
        }
        Err(_) => None,
    };

    if let Some((prov, family, label, model)) = primary_ready {
        return Ok((prov, family, label, model, None, false, Vec::new()));
    }

    if let Some((prov, family, label, model, fb_spec)) =
        resolve_explicit_fallbacks(config, &entries, &fallbacks)
    {
        return Ok((
            prov,
            family,
            label,
            model,
            Some(format!(
                "fallback ({fb_spec}) · primary '{explicit_spec}' unavailable"
            )),
            true,
            Vec::new(),
        ));
    }

    Err(format!(
        "Primary target '{explicit_spec}' is unavailable and all explicit fallbacks ({}) failed",
        fallbacks.join(", ")
    ))
}

#[derive(Clone, Debug)]
enum SpawnContextAttachment {
    Message { text: String, label: Option<String> },
    File { path: String },
    Board { item_id: String },
}

#[derive(Clone, Debug)]
struct SpawnContextSpec {
    mode: String,
    attachments: Vec<SpawnContextAttachment>,
    include_diff: bool,
}

fn parse_spawn_context(val: &Value) -> Result<Option<SpawnContextSpec>, String> {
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
    let mode = match val["mode"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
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
fn read_attached_context_file(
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
    if !allowed_roots.iter().any(|root| canon_file.starts_with(root)) {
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
fn read_attached_board_item(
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
    let canon_file = fs::canonicalize(&full_raw)
        .map_err(|_| "Board item file no longer exists".to_owned())?;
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

fn format_review_diff_context(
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
fn normalize_isolation(raw: Option<&str>, role: &str, has_git_head: bool) -> &'static str {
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
fn build_side_context_brief(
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

fn build_context_brief_inner(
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
    let title = record["title"].as_str().unwrap_or("Conversation").to_owned();
    let status = record["status"].as_str().unwrap_or("idle").to_owned();
    let timeline = host.timeline(agent_id)?;

    let mut first_user: Option<String> = None;
    let mut turns: Vec<(String, String)> = Vec::new();
    let mut touched: Vec<String> = Vec::new();
    let mut latest_todos: Vec<(String, String)> = Vec::new();
    let mut turn_count: usize = 0;

    for item in timeline.items() {
        match item["type"].as_str() {
            Some("user_message") => {
                let t = item["text"].as_str().unwrap_or_default().trim();
                if t.is_empty() {
                    continue;
                }
                turn_count += 1;
                if first_user.is_none() {
                    first_user = Some(truncate_chars(t, 600));
                }
                turns.push(("User".to_owned(), truncate_chars(t, 1200)));
            }
            Some("assistant_message") => {
                let t = item["text"].as_str().unwrap_or_default().trim();
                if t.is_empty() {
                    continue;
                }
                turns.push(("Assistant".to_owned(), truncate_chars(t, 1800)));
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
                            let st = entry["status"]
                                .as_str()
                                .unwrap_or(if entry["completed"] == true { "completed" } else { "pending" });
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
    }

    let mut brief = String::new();
    if !handoff_footer {
        brief.push_str(&format!("## Parent Conversation Status\n{status}\n\n"));
    }
    brief.push_str(&format!("## Goal\n{}\n", first_user.unwrap_or(title)));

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

    if !turns.is_empty() {
        brief.push_str("\n## Recent Context\n");
        let recent_budget = limit.saturating_sub(brief.len()).max(2000);
        let mut kept: Vec<String> = Vec::new();
        let mut used = 0usize;
        for (who, body) in turns.iter().rev().take(8) {
            let block = format!("**{who}**: {body}\n");
            if used + block.len() > recent_budget && !kept.is_empty() {
                break;
            }
            used += block.len();
            kept.push(block);
        }
        kept.reverse();
        for block in kept {
            brief.push_str(&block);
            brief.push('\n');
        }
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
        "brief": truncate_chars(brief.trim(), limit),
    }))
}

/// Returns `true` when `agent` is a delegated worker whose completion should
/// be coalesced into its parent's Inbox instead of spamming push notifications.
pub(crate) fn is_notifying_worker(agent: &Value) -> bool {
    agent
        .pointer("/lineage/notifyParent")
        .and_then(Value::as_bool)
        == Some(true)
        && agent
            .pointer("/lineage/parentAgentId")
            .and_then(Value::as_str)
            .is_some_and(|p| !p.is_empty())
}

/// Returns `true` if `agent_id` can still be automatically woken by deliveries
/// from notifying child workers (not archived, not errored, not collaboration-stopped,
/// and circuit breaker not tripped).
fn can_auto_wake_from_workers(state: &State, agent_id: &str) -> bool {
    let Some(agent) = state.agents.get(agent_id) else {
        return false;
    };
    agent["archivedAt"].is_null()
        && agent["status"] != "error"
        && !is_collaboration_stopped(state, agent_id)
        && agent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) < MAX_CONSECUTIVE_FAILURES
}

/// Returns `true` if `worker_id` (a direct notifying child of some parent) is
/// still in progress from its parent's perspective:
/// - running, initializing, or settling (computing worktree diff / artifacts), OR
/// - waiting on its own active notifying subtree to settle and synthesize.
fn is_notifying_worker_busy(
    state: &State,
    worker_id: &str,
    visited: &mut std::collections::HashSet<String>,
) -> bool {
    let Some(agent) = state.agents.get(worker_id) else {
        return false;
    };
    if !agent["archivedAt"].is_null()
        || agent.pointer("/lineage/visibility").and_then(Value::as_str) == Some("promoted")
        || !is_notifying_worker(agent)
    {
        return false;
    }
    if matches!(agent["status"].as_str(), Some("running" | "initializing"))
        || agent.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
    {
        return true;
    }
    has_active_notifying_subtree_inner(state, worker_id, visited)
}

fn has_active_notifying_subtree_inner(
    state: &State,
    agent_id: &str,
    visited: &mut std::collections::HashSet<String>,
) -> bool {
    if !visited.insert(agent_id.to_owned()) {
        return false;
    }
    if !can_auto_wake_from_workers(state, agent_id) {
        return false;
    }
    if state.inbox.get(agent_id).is_some_and(|q| !q.is_empty()) {
        return true;
    }
    for (child_id, child) in &state.agents {
        if child["archivedAt"].is_null()
            && child.pointer("/lineage/parentAgentId").and_then(Value::as_str) == Some(agent_id)
            && child.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
            && is_notifying_worker(child)
            && is_notifying_worker_busy(state, child_id, visited)
        {
            return true;
        }
    }
    false
}

/// Returns `true` when `agent_id` is still waiting on its supervised notifying
/// subtree (either queued inbox items on `agent_id`, or any notifying descendant
/// chain that is running, initializing, settling, or waiting on its own inbox)
/// while still eligible to wake up (not stopped, errored, or breaker-tripped).
pub(crate) fn has_active_notifying_subtree(state: &State, agent_id: &str) -> bool {
    let mut visited = std::collections::HashSet::new();
    has_active_notifying_subtree_inner(state, agent_id, &mut visited)
}

/// Number of active supervised child workers under `parent_id` that are
/// configured to automatically wake `parent_id` — including direct notifying
/// children that are running, initializing, settling, or waiting on their own
/// active notifying descendants to synthesize.
pub(crate) fn active_notifying_workers(state: &State, parent_id: &str) -> usize {
    state
        .agents
        .iter()
        .filter(|(child_id, a)| {
            a["archivedAt"].is_null()
                && a.pointer("/lineage/parentAgentId").and_then(Value::as_str) == Some(parent_id)
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && is_notifying_worker(a)
                && {
                    let mut visited = std::collections::HashSet::new();
                    visited.insert(parent_id.to_owned());
                    is_notifying_worker_busy(state, child_id, &mut visited)
                }
        })
        .count()
}

/// Counts non-archived, non-handoff workers under `root_id`, scoped to
/// `automation_run_id` when present so threaded follow-up automation runs get a
/// fresh `maxWorkers` budget.
fn count_automation_run_workers(
    state: &State,
    root_id: &str,
    automation_run_id: Option<&str>,
) -> usize {
    workers_under(state, root_id)
        .into_iter()
        .filter_map(|wid| state.agents.get(&wid))
        .filter(|a| {
            a["archivedAt"].is_null()
                && a.pointer("/lineage/role").and_then(Value::as_str) != Some("handoff")
                && match automation_run_id {
                    Some(rid) => {
                        a.pointer("/lineage/automationRunId").and_then(Value::as_str) == Some(rid)
                    }
                    None => true,
                }
        })
        .count()
}

fn has_pending_worker_spawns_for_root(host: &Host, root_id: &str) -> bool {
    host.pending_worker_spawns
        .iter()
        .any(|((root, _), count)| root == root_id && *count > 0)
}

fn decrement_pending_spawn(host: &mut Host, key: &(String, Option<String>)) {
    if let Some(count) = host.pending_worker_spawns.get_mut(key) {
        if *count <= 1 {
            host.pending_worker_spawns.remove(key);
        } else {
            *count -= 1;
        }
    }
}

/// RAII reservation tracking an in-flight async worker spawn across Step 2 `.await`
/// boundaries so concurrent spawns cannot bypass `maxWorkers` and cancellation sees
/// pending spawns even before the child record is inserted.
struct SpawnReservation {
    shared: Shared,
    key: (String, Option<String>),
    active: bool,
}

impl SpawnReservation {
    fn acquire(shared: &Shared, host: &mut Host, key: (String, Option<String>)) -> Self {
        *host.pending_worker_spawns.entry(key.clone()).or_insert(0) += 1;
        Self {
            shared: shared.clone(),
            key,
            active: true,
        }
    }

    fn release_with(&mut self, host: &mut Host) {
        if !self.active {
            return;
        }
        self.active = false;
        decrement_pending_spawn(host, &self.key);
    }
}

impl Drop for SpawnReservation {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        self.active = false;
        if let Ok(mut host) = self.shared.try_borrow_mut() {
            decrement_pending_spawn(&mut host, &self.key);
        }
    }
}

/// Resolves the effective per-worker turn timeout (in seconds) for `agent`.
/// Precedence: per-worker `lineage.timeoutSecs` -> `config.orchestration.workerTimeoutSecs` -> `DEFAULT_WORKER_TIMEOUT_SECS`.
/// `0` explicitly disables timeout enforcement.
pub(crate) fn worker_timeout_secs(config: &Value, agent: &Value) -> u64 {
    if let Some(secs) = agent.pointer("/lineage/timeoutSecs").and_then(Value::as_u64) {
        return secs;
    }
    if let Some(secs) = config
        .pointer("/orchestration/workerTimeoutSecs")
        .and_then(Value::as_u64)
    {
        return secs;
    }
    DEFAULT_WORKER_TIMEOUT_SECS
}

/// Resolves per-worker timeout with any owning automation's `workerTimeoutSecs` cap applied.
pub(crate) fn effective_worker_timeout_secs(
    home: &Path,
    config: &Value,
    state: &State,
    agent: &Value,
) -> u64 {
    let base = worker_timeout_secs(config, agent);
    let agent_id = agent["id"].as_str().unwrap_or_default();
    let Some(policy) = (!agent_id.is_empty())
        .then(|| crate::schedule::orchestration_policy_in(Some(home), state, agent_id))
        .flatten()
    else {
        return base;
    };
    let cap = match policy.worker_timeout_secs {
        Some(0) => return base,
        Some(explicit) => explicit,
        None => crate::schedule::DEFAULT_AUTOMATION_WORKER_TIMEOUT_SECS,
    };
    if base == 0 { cap } else { base.min(cap) }
}

/// Immediately cancels and drops all running/initializing supervised descendants
/// of `root_agent_id` when an automation run ends, fails, times out, or is
/// canceled — leaving ZERO orphaned workers behind.
pub(crate) fn teardown_automation_children(
    host: &mut Host,
    root_agent_id: &str,
    stop_parent: bool,
) -> Vec<String> {
    let descendants: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(id, a)| {
            id.as_str() != root_agent_id
                && a["archivedAt"].is_null()
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && is_ancestor(&host.state, id, root_agent_id)
        })
        .map(|(id, _)| id.clone())
        .collect();

    let has_pending_spawns = has_pending_worker_spawns_for_root(host, root_agent_id);
    host.state.inbox.remove(root_agent_id);
    host.inbox_retry.remove(root_agent_id);
    if stop_parent
        && (!descendants.is_empty() || has_pending_spawns)
        && let Some(root) = host.state.agents.get_mut(root_agent_id)
    {
        root["collaborationStopped"] = json!(true);
    }

    let mut canceled = Vec::new();
    for child_id in descendants {
        host.state.inbox.remove(&child_id);
        host.inbox_retry.remove(&child_id);
        let is_active = if let Some(child) = host.state.agents.get_mut(&child_id) {
            let active = matches!(child["status"].as_str(), Some("running" | "initializing"));
            if active {
                if !child["lineage"].is_object() {
                    child["lineage"] = json!({});
                }
                if let Some(lineage) = child["lineage"].as_object_mut() {
                    lineage.insert("canceledByParent".into(), json!(true));
                }
            }
            active
        } else {
            false
        };
        if is_active {
            host.drop_session(&child_id);
            if host.finished(&child_id, &Outcome::Canceled).is_some() {
                canceled.push(child_id);
            }
        }
    }
    canceled
}

/// True if `agent_id` or any ancestor up to root has `collaborationStopped == true`.
pub(crate) fn is_collaboration_stopped(state: &State, agent_id: &str) -> bool {
    let mut cur = agent_id;
    for _ in 0..=MAX_DEPTH + 2 {
        let Some(agent) = state.agents.get(cur) else {
            break;
        };
        if agent["collaborationStopped"] == true {
            return true;
        }
        let Some(parent) = agent
            .pointer("/lineage/parentAgentId")
            .and_then(Value::as_str)
            .filter(|p| !p.is_empty())
        else {
            break;
        };
        cur = parent;
    }
    false
}

/// Scoped subtree teardown when a single supervised worker `worker_id` times out.
///
/// Unlike `on_parent_cancel` (which engages `root.collaborationStopped` on root cancel),
/// this NEVER stops `root` or healthy sibling branches:
/// - clears `state.inbox` and `inbox_retry` for `worker_id` and its non-promoted descendants
///   so already-queued deliveries cannot immediately restart the timed-out worker
/// - marks `worker_id` (and its descendants) `collaborationStopped = true`
/// - marks `lineage.canceledByParent = true` on active descendants, drops their sessions
///   immediately, and finishes them with `Outcome::Canceled`.
fn cancel_timed_out_subtree(host: &mut Host, worker_id: &str) -> Vec<String> {
    let descendants: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(id, a)| {
            id.as_str() != worker_id
                && a["archivedAt"].is_null()
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && is_ancestor(&host.state, id, worker_id)
        })
        .map(|(id, _)| id.clone())
        .collect();

    host.state.inbox.remove(worker_id);
    host.inbox_retry.remove(worker_id);
    if let Some(worker) = host.state.agents.get_mut(worker_id) {
        worker["collaborationStopped"] = json!(true);
    }

    let mut canceled = Vec::new();
    for child_id in descendants {
        host.state.inbox.remove(&child_id);
        host.inbox_retry.remove(&child_id);
        let is_active = if let Some(child) = host.state.agents.get_mut(&child_id) {
            child["collaborationStopped"] = json!(true);
            let active = matches!(child["status"].as_str(), Some("running" | "initializing"));
            if active {
                if !child["lineage"].is_object() {
                    child["lineage"] = json!({});
                }
                if let Some(lineage) = child["lineage"].as_object_mut() {
                    lineage.insert("canceledByParent".into(), json!(true));
                }
            }
            active
        } else {
            false
        };
        if is_active {
            host.drop_session(&child_id);
            if host.finished(&child_id, &Outcome::Canceled).is_some() {
                canceled.push(child_id);
            }
        }
    }
    canceled
}

/// Checks active supervised workers against their turn timeout. Workers waiting
/// on `pendingPermissions` are never timed out. A timed-out worker is dropped,
/// marked `error` with `"Worker timed out after Xs"`, and delivered to its parent
/// so any siblings sharing a `wakeGroupId` are immediately unblocked.
pub(crate) fn enforce_worker_timeouts(shared: &Shared) {
    let timed_out: Vec<(String, u64)> = {
        let host = shared.borrow();
        let config = crate::config::read(&host.home).unwrap_or(Value::Null);
        let now_utc = chrono::Utc::now();
        host.state
            .agents
            .iter()
            .filter_map(|(agent_id, agent)| {
                if !agent["archivedAt"].is_null() {
                    return None;
                }
                let is_supervised =
                    agent.pointer("/lineage/visibility").and_then(Value::as_str)
                        == Some("supervised")
                        && agent["parentAgentId"].as_str().is_some()
                        && agent.pointer("/lineage/role").and_then(Value::as_str)
                            != Some("handoff");
                if !is_supervised {
                    return None;
                }
                if !matches!(agent["status"].as_str(), Some("running" | "initializing")) {
                    return None;
                }
                // Never time out a worker politely waiting for human approval.
                if agent["pendingPermissions"]
                    .as_array()
                    .is_some_and(|p| !p.is_empty())
                {
                    return None;
                }
                let timeout_secs =
                    effective_worker_timeout_secs(&host.home, &config, &host.state, agent);
                if timeout_secs == 0 {
                    return None;
                }
                let anchor_str = agent["timeoutBaseAt"]
                    .as_str()
                    .or_else(|| agent["turnStartedAt"].as_str())
                    .or_else(|| agent["lastUserMessageAt"].as_str())
                    .or_else(|| agent["createdAt"].as_str())?;
                let anchor = chrono::DateTime::parse_from_rfc3339(anchor_str).ok()?;
                let elapsed = (now_utc - anchor.to_utc()).num_seconds();
                (elapsed >= timeout_secs as i64).then(|| (agent_id.clone(), timeout_secs))
            })
            .collect()
    };

    for (worker_id, timeout_secs) in timed_out {
        let outcome = Outcome::failed_with(
            FailureKind::Fatal,
            format!("Worker timed out after {timeout_secs}s"),
        );
        let (force_canceled_descendants, reply) = {
            let mut host = shared.borrow_mut();
            // Re-verify still running and without pending permissions after re-acquiring borrow.
            let still_due = host.state.agents.get(&worker_id).is_some_and(|agent| {
                agent["archivedAt"].is_null()
                    && matches!(agent["status"].as_str(), Some("running" | "initializing"))
                    && agent["pendingPermissions"]
                        .as_array()
                        .is_none_or(Vec::is_empty)
            });
            if !still_due {
                continue;
            }
            let descendants = cancel_timed_out_subtree(&mut host, &worker_id);
            host.drop_session(&worker_id);
            let reply = host.finished(&worker_id, &outcome);
            (descendants, reply)
        };
        for child_id in force_canceled_descendants {
            on_finished(shared, &child_id, &Outcome::Canceled, None);
        }
        if let Some(reply) = reply {
            on_finished(shared, &worker_id, &outcome, reply.as_deref());
        }
    }
}

/// Periodic reconciler (called at daemon startup and every 2s):
/// - enforces per-worker turn timeouts (unblocking `wakeGroupId` barriers)
/// - keeps warm parent sessions alive while notifying workers are running
/// - retries/flushes any ready deliveries persisted in `state.inbox` (respecting
///   exponential backoff for transient failures).
pub(crate) fn reconcile_inboxes(shared: &Shared) {
    crate::schedule::enforce_run_timeouts(shared);
    enforce_worker_timeouts(shared);
    let due_parents: Vec<String> = {
        let mut host = shared.borrow_mut();
        host.keepalive_waiting_parents();
        if host.state.inbox.is_empty() {
            return;
        }
        let now = Instant::now();
        host.state
            .inbox
            .iter()
            .filter(|(parent_id, items)| {
                !items.is_empty()
                    && host
                        .inbox_retry
                        .get(*parent_id)
                        .is_none_or(|(_, next_at)| now >= *next_at)
            })
            .map(|(parent_id, _)| parent_id.clone())
            .collect()
    };
    for parent_id in due_parents {
        maybe_flush_inbox(shared, &parent_id);
    }
}

/// Called when a human sends a normal message to `agent_id`:
/// - clears `collaborationStopped` and resets `consecutiveWorkerFailures` on root
/// - consumes any `pendingHandoff` brief to prepend to the provider prompt (without cluttering the user bubble).
pub(crate) fn on_human_message(host: &mut Host, agent_id: &str) -> Option<String> {
    let root = root_of(&host.state, agent_id);
    host.inbox_retry.remove(agent_id);
    host.inbox_retry.remove(&root);
    if agent_id == root
        && let Some(root_agent) = host.state.agents.get_mut(&root)
    {
        if root_agent["collaborationStopped"] == true {
            root_agent["collaborationStopped"] = json!(false);
        }
        if root_agent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) > 0 {
            root_agent["consecutiveWorkerFailures"] = json!(0);
        }
    }
    let agent = host.state.agents.get_mut(agent_id)?;
    if agent["collaborationStopped"] == true {
        agent["collaborationStopped"] = json!(false);
    }
    if agent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) > 0 {
        agent["consecutiveWorkerFailures"] = json!(0);
    }
    let pending = agent["pendingHandoff"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if pending.is_some() {
        agent["pendingHandoff"] = Value::Null;
    }
    pending
}

/// Whole-tree stop barrier: when the user cancels a root conversation that has
/// supervised workers, mark `collaborationStopped = true` on root and stop all
/// running supervised descendants. Canceling a single child worker stops only
/// that worker (and its own descendants) without freezing the parent tree.
/// Returns any descendants that were synchronously force-canceled so the caller
/// can fire `on_finished` outside the `Host` borrow.
pub(crate) fn on_parent_cancel(host: &mut Host, agent_id: &str) -> Vec<String> {
    let root = root_of(&host.state, agent_id);
    // Only engage the whole-tree stop barrier when the root conversation itself
    // is canceled and actually has non-archived supervised workers.
    if agent_id == root {
        let has_children = host.state.agents.values().any(|a| {
            a["archivedAt"].is_null()
                && a.pointer("/lineage/rootAgentId").and_then(Value::as_str) == Some(root.as_str())
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && a["id"].as_str() != Some(root.as_str())
        }) || has_pending_worker_spawns_for_root(host, &root);
        if has_children
            && let Some(root_agent) = host.state.agents.get_mut(&root)
        {
            root_agent["collaborationStopped"] = json!(true);
        }
    }
    let descendants: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(id, a)| {
            id.as_str() != agent_id
                && a["archivedAt"].is_null()
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && matches!(a["status"].as_str(), Some("running" | "initializing"))
                && is_ancestor(&host.state, id, agent_id)
        })
        .map(|(id, _)| id.clone())
        .collect();
    let mut force_canceled = Vec::new();
    for child_id in descendants {
        if host.cancel_single(&child_id) {
            force_canceled.push(child_id);
        }
    }
    force_canceled
}

/// Persists a full uncommitted diff under `<home>/review-diffs/<worker_id>.diff`
/// when a reviewer's inline preview had to be truncated, pruning older files
/// beyond 16 so disk usage stays bounded.
fn write_review_diff_artifact(
    home: &Path,
    worker_id: &str,
    full_patch: &str,
) -> Option<std::path::PathBuf> {
    let dir = home.join("review-diffs");
    fs::create_dir_all(&dir).ok()?;
    let path = dir.join(format!("{worker_id}.diff"));
    fs::write(&path, full_patch).ok()?;
    if let Ok(entries) = fs::read_dir(&dir) {
        let mut files: Vec<(std::time::SystemTime, std::path::PathBuf)> = entries
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                if p.extension().and_then(|s| s.to_str()) != Some("diff") || p == path {
                    return None;
                }
                let modified = e
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .unwrap_or(std::time::UNIX_EPOCH);
                Some((modified, p))
            })
            .collect();
        if files.len() >= 16 {
            files.sort_by_key(|(t, _)| *t);
            let excess = files.len() + 1 - 16;
            for (_, old) in files.into_iter().take(excess) {
                let _ = fs::remove_file(old);
            }
        }
    }
    Some(path)
}

fn remove_review_diff_artifact(home: &Path, worker_id: &str) {
    let _ = fs::remove_file(home.join("review-diffs").join(format!("{worker_id}.diff")));
}

/// When a parent agent is archived, stop and archive its supervised descendants
/// (without deleting dirty worktree folders).
pub(crate) fn on_parent_archive(host: &mut Host, agent_id: &str) {
    let children: Vec<String> = host
        .state
        .agents
        .iter()
        .filter(|(id, a)| {
            id.as_str() != agent_id
                && a["archivedAt"].is_null()
                && a.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && is_ancestor(&host.state, id, agent_id)
        })
        .map(|(id, _)| id.clone())
        .collect();
    let at = now();
    host.state.inbox.remove(agent_id);
    for child_id in &children {
        host.state.inbox.remove(child_id);
        if let Some(child) = host.state.agents.get_mut(child_id) {
            child["archivedAt"] = at.clone();
            child["status"] = json!("idle");
            child["pendingPermissions"] = json!([]);
            if let Some(obj) = child.as_object_mut() {
                obj.remove("turnStartedAt");
                obj.remove("timeoutBaseAt");
            }
        }
        host.drop_session(child_id);
        remove_review_diff_artifact(&host.home, child_id);
    }
    for child_id in &children {
        host.update_agent(child_id);
    }
}

/// The workers that are part of `agent_id`'s conversation, and theirs: shown
/// only with it, they go with it. One promoted, or handed off to, is a
/// conversation of its own, and so is what it started.
pub(crate) fn workers_under(state: &State, agent_id: &str) -> Vec<String> {
    let mut found = vec![agent_id.to_owned()];
    let mut at = 0;
    while at < found.len() {
        let parent = found[at].clone();
        for (id, agent) in &state.agents {
            if agent["parentAgentId"]
                .as_str()
                .or_else(|| agent.pointer("/lineage/parentAgentId").and_then(Value::as_str))
                == Some(parent.as_str())
                && agent.pointer("/lineage/visibility").and_then(Value::as_str) != Some("promoted")
                && !found.contains(id)
            {
                found.push(id.clone());
            }
        }
        at += 1;
    }
    found.split_off(1)
}

/// Rolled-up orchestration tree stats (`totalWorkers`, `activeWorkers`,
/// `totalCostUsd`, `totalDurationMs`) across `agent_id` and all of its
/// non-archived supervised descendants. Returns `None` when `agent_id` has no
/// supervised workers so ordinary single-agent conversations carry zero extra fields.
pub(crate) fn tree_stats(state: &State, agent_id: &str) -> Option<Value> {
    let descendants: Vec<&Value> = workers_under(state, agent_id)
        .into_iter()
        .filter_map(|id| state.agents.get(&id))
        .filter(|a| {
            a["archivedAt"].is_null()
                && a.pointer("/lineage/role").and_then(Value::as_str) != Some("handoff")
        })
        .collect();
    if descendants.is_empty() {
        return None;
    }
    let total_workers = descendants.len();
    let active_workers = descendants
        .iter()
        .filter(|a| {
            matches!(a["status"].as_str(), Some("running" | "initializing"))
                || a.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
        })
        .count();

    let now_utc = chrono::Utc::now();
    let mut total_cost_usd = 0.0f64;
    let mut has_cost = false;
    let mut total_duration_ms = 0u64;

    let all_nodes = state.agents.get(agent_id).into_iter().chain(descendants);
    for node in all_nodes {
        if let Some(cost) = node
            .pointer("/lastUsage/totalCostUsd")
            .and_then(Value::as_f64)
            .filter(|c| c.is_finite() && *c > 0.0)
        {
            total_cost_usd += cost;
            has_cost = true;
        }
        let persisted_ms = node["totalDurationMs"].as_u64().unwrap_or(0);
        total_duration_ms = total_duration_ms.saturating_add(persisted_ms);
        if matches!(node["status"].as_str(), Some("running" | "initializing"))
            && let Some(started) = node["turnStartedAt"]
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        {
            let live_ms = (now_utc - started.to_utc()).num_milliseconds().max(0) as u64;
            total_duration_ms = total_duration_ms.saturating_add(live_ms);
        }
    }

    let mut stats = json!({
        "totalWorkers": total_workers,
        "activeWorkers": active_workers,
        "totalDurationMs": total_duration_ms,
    });
    if has_cost {
        let rounded = (total_cost_usd * 1_000_000.0).round() / 1_000_000.0;
        stats["totalCostUsd"] = json!(rounded);
    }
    Some(stats)
}

/// Lifecycle hook invoked from `Host::finished` whenever any agent finishes a turn.
pub(crate) fn on_finished(
    shared: &Shared,
    agent_id: &str,
    outcome: &Outcome,
    reply: Option<&str>,
) {
    let (notify_parent, parent_id, canceled_by_parent, worktree_info, run_dir_info, worker_summary) = {
        let mut host = shared.borrow_mut();
        // When a notifying worker finishes an intermediate turn while waiting on its own
        // active notifying children (or already-queued child deliveries in its own inbox),
        // defer reporting up to its parent until those children settle and this worker
        // completes its final synthesis turn.
        let defer_to_own_subtree = matches!(outcome, Outcome::Completed)
            && has_active_notifying_subtree(&host.state, agent_id);
        let Some(agent) = host.state.agents.get_mut(agent_id) else {
            return;
        };
        let parent_id = agent
            .pointer("/lineage/parentAgentId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let notify_parent = is_notifying_worker(agent) && !defer_to_own_subtree;
        let canceled_by_parent = agent
            .pointer("/lineage/canceledByParent")
            .and_then(Value::as_bool)
            == Some(true);
        if canceled_by_parent
            && let Some(lineage) = agent["lineage"].as_object_mut()
        {
            lineage.remove("canceledByParent");
        }
        let wt = (!defer_to_own_subtree)
            .then(|| {
                agent
                    .pointer("/lineage/worktreeDir")
                    .and_then(Value::as_str)
                    .filter(|d| !d.is_empty())
                    .map(|dir| {
                        (
                            dir.to_owned(),
                            agent
                                .pointer("/lineage/baseSha")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                        )
                    })
            })
            .flatten();
        let run_dir = (!defer_to_own_subtree
            && agent.pointer("/lineage/isolation").and_then(Value::as_str)
                == Some("isolated-dir"))
        .then(|| {
            agent
                .pointer("/lineage/runDir")
                .and_then(Value::as_str)
                .filter(|d| !d.is_empty())
                .map(str::to_owned)
        })
        .flatten();
        let status = match outcome {
            Outcome::Completed => "completed",
            Outcome::Canceled => "canceled",
            Outcome::Failed { .. } => "failed",
        };
        let error = outcome.failure_message().map(str::to_owned);
        let summary = json!({
            "id": id(),
            "workerId": agent_id,
            "provider": agent["provider"],
            "model": agent["model"],
            "role": agent.pointer("/lineage/role").cloned().unwrap_or_else(|| json!("worker")),
            "label": agent.pointer("/lineage/label").cloned().unwrap_or_else(|| agent["title"].clone()),
            "isolation": agent.pointer("/lineage/isolation").cloned().unwrap_or_else(|| json!("shared-readonly")),
            "wakeGroupId": agent.pointer("/lineage/wakeGroupId").cloned().unwrap_or(Value::Null),
            "worktreeDir": agent.pointer("/lineage/worktreeDir").cloned().unwrap_or(Value::Null),
            "worktreeBranch": agent.pointer("/lineage/worktreeBranch").cloned().unwrap_or(Value::Null),
            "runDir": agent.pointer("/lineage/runDir").cloned().unwrap_or(Value::Null),
            "status": status,
            "error": error,
            "reply": truncate_chars(reply.unwrap_or_default().trim(), 6000),
            "at": now(),
        });
        (
            notify_parent,
            parent_id,
            canceled_by_parent,
            wt,
            run_dir,
            summary,
        )
    };

    // If a worktree or isolated-dir exists, refresh its diffStat / artifacts asynchronously
    // before flushing inbox. Mark `lineage.settling = true` synchronously so a sibling worker
    // finishing milliseconds earlier does not flush the cohort before this worker's delivery lands.
    if let Some((wt_dir, base_sha)) = worktree_info {
        if notify_parent {
            let mut host = shared.borrow_mut();
            if let Some(worker) = host.state.agents.get_mut(agent_id)
                && worker["lineage"].is_object()
            {
                worker["lineage"]["settling"] = json!(true);
            }
        }
        let shared = shared.clone();
        let worker_id = agent_id.to_owned();
        tokio::task::spawn_local(async move {
            let diff = git::diff_summary(&wt_dir, base_sha.as_deref()).await;
            let mut delivery = worker_summary;
            {
                let mut host = shared.borrow_mut();
                if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                    if let Some(obj) = worker["lineage"].as_object_mut() {
                        obj.remove("settling");
                    }
                    if let Some(diff) = diff.clone() {
                        worker["lineage"]["diffStat"] = diff.clone();
                    }
                    let _ = host.persist();
                }
                if let Some(diff) = diff {
                    host.update_agent(&worker_id);
                    delivery["diffStat"] = diff;
                }
            }
            finish_worker_delivery(
                &shared,
                &worker_id,
                notify_parent,
                parent_id,
                canceled_by_parent,
                delivery,
            );
        });
    } else if let Some(run_dir) = run_dir_info {
        if notify_parent {
            let mut host = shared.borrow_mut();
            if let Some(worker) = host.state.agents.get_mut(agent_id)
                && worker["lineage"].is_object()
            {
                worker["lineage"]["settling"] = json!(true);
            }
        }
        let shared = shared.clone();
        let worker_id = agent_id.to_owned();
        tokio::task::spawn_local(async move {
            let scan_path = std::path::PathBuf::from(&run_dir);
            let artifacts = tokio::task::spawn_blocking(move || scan_run_dir_artifacts(&scan_path))
                .await
                .unwrap_or_default();
            let mut delivery = worker_summary;
            {
                let mut host = shared.borrow_mut();
                if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                    if let Some(obj) = worker["lineage"].as_object_mut() {
                        obj.remove("settling");
                    }
                    worker["lineage"]["artifacts"] = json!(artifacts);
                    let _ = host.persist();
                }
                host.update_agent(&worker_id);
                if !artifacts.is_empty() {
                    delivery["artifacts"] = json!(artifacts);
                }
            }
            finish_worker_delivery(
                &shared,
                &worker_id,
                notify_parent,
                parent_id,
                canceled_by_parent,
                delivery,
            );
        });
    } else {
        finish_worker_delivery(
            shared,
            agent_id,
            notify_parent,
            parent_id,
            canceled_by_parent,
            worker_summary,
        );
    }
}

fn finish_worker_delivery(
    shared: &Shared,
    agent_id: &str,
    notify_parent: bool,
    parent_id: Option<String>,
    canceled_by_parent: bool,
    delivery: Value,
) {
    if notify_parent
        && let Some(parent_id) = parent_id
    {
        let failed = delivery["status"] == "failed";
        let canceled = delivery["status"] == "canceled";
        let (tripped, parent_stopped, canceled_children, nested_escalation) = {
            let mut host = shared.borrow_mut();
            let exists = host
                .state
                .agents
                .get(&parent_id)
                .is_some_and(|p| p["archivedAt"].is_null());
            if !exists {
                return;
            }
            let root = root_of(&host.state, &parent_id);
            let parent_stopped = is_collaboration_stopped(&host.state, &parent_id)
                || host
                    .state
                    .agents
                    .get(&parent_id)
                    .is_some_and(|p| p["status"] == "error");
            // Always enqueue completed/failed deliveries; for canceled workers, enqueue a
            // canceled notice only when the user stopped that individual worker (not when
            // the whole tree or parent was stopped or the parent canceled its own worker via CLI).
            if !canceled || (!parent_stopped && !canceled_by_parent) {
                let queue = host.state.inbox.entry(parent_id.clone()).or_default();
                queue.push(delivery);
                if queue.len() > MAX_INBOX_PER_PARENT {
                    let excess = queue.len() - MAX_INBOX_PER_PARENT;
                    queue.drain(0..excess);
                }
            }
            let mut tripped = false;
            if let Some(parent) = host.state.agents.get_mut(&parent_id) {
                if failed {
                    let count = parent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) + 1;
                    parent["consecutiveWorkerFailures"] = json!(count);
                    if count >= MAX_CONSECUTIVE_FAILURES {
                        tripped = true;
                        parent["requiresAttention"] = json!(true);
                        parent["attentionReason"] = json!("error");
                    }
                } else if !canceled {
                    parent["consecutiveWorkerFailures"] = json!(0);
                }
            }
            let mut canceled_children: Vec<String> = Vec::new();
            let mut nested_escalation: Option<(String, Value)> = None;
            if tripped {
                let msg = format!(
                    "Worker circuit breaker paused automatic wakeups after {MAX_CONSECUTIVE_FAILURES} consecutive failures. Review worker logs or resume collaboration."
                );
                let _ = host.append(
                    &parent_id,
                    json!({
                        "type": "notification",
                        "message": msg,
                    }),
                );
                let is_scheduled_root = host
                    .state
                    .agents
                    .get(&parent_id)
                    .and_then(|p| p.pointer("/labels/aries.schedule-id"))
                    .is_some_and(|v| !v.is_null());
                if is_scheduled_root {
                    crate::schedule::fail_run(&mut host, &parent_id, &msg);
                    canceled_children =
                        teardown_automation_children(&mut host, &parent_id, true);
                    let root_active = host.state.agents.get(&parent_id).is_some_and(|p| {
                        matches!(p["status"].as_str(), Some("running" | "initializing"))
                    });
                    if root_active {
                        host.drop_session(&parent_id);
                        let outcome = Outcome::failed_with(
                            crate::provider::FailureKind::Fatal,
                            msg.clone(),
                        );
                        let _ = host.finished(&parent_id, &outcome);
                    } else if let Some(parent) = host.state.agents.get_mut(&parent_id) {
                        parent["status"] = json!("error");
                        parent["requiresAttention"] = json!(true);
                        parent["attentionReason"] = json!("error");
                        parent["updatedAt"] = now();
                    }
                } else if let Some(parent_snapshot) = host.state.agents.get(&parent_id).cloned()
                    && is_notifying_worker(&parent_snapshot)
                    && let Some(grandparent_id) = parent_snapshot
                        .pointer("/lineage/parentAgentId")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                {
                    // If a nested notifying worker's own circuit breaker trips, tear down
                    // its remaining children, stop it if active, and report its failure up
                    // to its parent so an automation or waiting root never stalls.
                    canceled_children =
                        teardown_automation_children(&mut host, &parent_id, true);
                    let parent_active = matches!(
                        parent_snapshot["status"].as_str(),
                        Some("running" | "initializing")
                    );
                    if parent_active {
                        host.drop_session(&parent_id);
                        let outcome = Outcome::failed_with(
                            crate::provider::FailureKind::Fatal,
                            msg.clone(),
                        );
                        let _ = host.finished(&parent_id, &outcome);
                    } else if let Some(parent) = host.state.agents.get_mut(&parent_id) {
                        parent["status"] = json!("error");
                        parent["requiresAttention"] = json!(true);
                        parent["attentionReason"] = json!("error");
                        parent["updatedAt"] = now();
                    }
                    let escalated = json!({
                        "id": id(),
                        "workerId": parent_id,
                        "provider": parent_snapshot["provider"],
                        "model": parent_snapshot["model"],
                        "role": parent_snapshot.pointer("/lineage/role").cloned().unwrap_or_else(|| json!("worker")),
                        "label": parent_snapshot.pointer("/lineage/label").cloned().unwrap_or_else(|| parent_snapshot["title"].clone()),
                        "isolation": parent_snapshot.pointer("/lineage/isolation").cloned().unwrap_or_else(|| json!("shared-readonly")),
                        "wakeGroupId": parent_snapshot.pointer("/lineage/wakeGroupId").cloned().unwrap_or(Value::Null),
                        "worktreeDir": parent_snapshot.pointer("/lineage/worktreeDir").cloned().unwrap_or(Value::Null),
                        "worktreeBranch": parent_snapshot.pointer("/lineage/worktreeBranch").cloned().unwrap_or(Value::Null),
                        "runDir": parent_snapshot.pointer("/lineage/runDir").cloned().unwrap_or(Value::Null),
                        "status": "failed",
                        "error": msg,
                        "reply": "",
                        "at": now(),
                    });
                    nested_escalation = Some((grandparent_id, escalated));
                }
                // Notify immediately AFTER any `host.finished(...)` call so `note_now`
                // clears any delayed failure push and sends exactly one immediate alert.
                if let Some(note) = crate::push::note_of(
                    &host.state,
                    &parent_id,
                    aries_push::Kind::Failed,
                    msg,
                    None,
                ) {
                    host.push.note_now(note);
                }
            }
            let _ = host.persist();
            host.update_agent(&parent_id);
            if root != parent_id {
                host.update_agent(&root);
            }
            (tripped, parent_stopped, canceled_children, nested_escalation)
        };
        for child_id in canceled_children {
            on_finished(shared, &child_id, &Outcome::Canceled, None);
        }
        if let Some((grandparent_id, escalated)) = nested_escalation {
            finish_worker_delivery(
                shared,
                &parent_id,
                true,
                Some(grandparent_id),
                false,
                escalated,
            );
        }
        // Always attempt to flush unless circuit breaker or stop barrier is engaged,
        // so canceling one worker unblocks any completed siblings waiting in its cohort.
        if !tripped && !parent_stopped {
            maybe_flush_inbox(shared, &parent_id);
        }
    } else if let Some(parent_id) = parent_id {
        // Non-notifying worker (e.g. review or side chat) settled: refresh parent/root `orchStats`.
        let mut host = shared.borrow_mut();
        let root = root_of(&host.state, &parent_id);
        host.update_agent(&parent_id);
        if root != parent_id {
            host.update_agent(&root);
        }
    }

    // If `agent_id` itself is a parent that just finished its turn, drain its queued inbox.
    maybe_flush_inbox(shared, agent_id);
}

/// Lifecycle hook called when a permission request is resolved on `agent_id`.
pub(crate) fn on_permission_settled(shared: &Shared, agent_id: &str) {
    maybe_flush_inbox(shared, agent_id);
}

/// Attempts to flush ready deliveries from `state.inbox[parent_id]` into ONE
/// coalesced turn on `parent_id`, respecting:
/// - Defer-not-Skip (waits while parent is busy or has pending permissions/questions)
/// - Whole-tree stop barrier (`collaborationStopped`) & circuit breaker
/// - Cohort Barrier (all workers sharing a `wakeGroupId` settle before waking parent)
/// - Unforgeable host provenance envelope.
pub(crate) fn maybe_flush_inbox(shared: &Shared, parent_id: &str) {
    struct BoardIndexItem {
        id: String,
        kind: String,
        title: String,
        summary: String,
        abs_path: String,
    }
    let (batch, board_index): (Vec<Value>, Option<(String, Vec<BoardIndexItem>)>) = {
        let mut host = shared.borrow_mut();
        let Some(parent) = host.state.agents.get(parent_id) else {
            return;
        };
        if !parent["archivedAt"].is_null() {
            return;
        }
        // Defer-not-Skip: never interrupt a running turn or pending ask_question/permission card,
        // and never auto-wake an agent currently in `error` state (e.g. a timed-out worker).
        if parent["status"] == "running"
            || parent["status"] == "initializing"
            || parent["status"] == "error"
        {
            return;
        }
        if parent["pendingPermissions"]
            .as_array()
            .is_some_and(|p| !p.is_empty())
        {
            return;
        }
        if is_collaboration_stopped(&host.state, parent_id) {
            return;
        }
        if parent["consecutiveWorkerFailures"].as_u64().unwrap_or(0) >= MAX_CONSECUTIVE_FAILURES {
            return;
        }
        let Some(queued) = host.state.inbox.get(parent_id) else {
            return;
        };
        if queued.is_empty() {
            return;
        }

        // Cohort Barrier: collect wake groups that still have active, settling, or
        // nested-subtree-waiting workers.
        let mut active_groups: std::collections::HashSet<String> = std::collections::HashSet::new();
        for (child_id, a) in &host.state.agents {
            if a["archivedAt"].is_null()
                && a.pointer("/lineage/parentAgentId").and_then(Value::as_str) == Some(parent_id)
                && let Some(g) = a.pointer("/lineage/wakeGroupId").and_then(Value::as_str)
                && !g.is_empty()
            {
                let mut visited = std::collections::HashSet::new();
                visited.insert(parent_id.to_owned());
                let busy = matches!(a["status"].as_str(), Some("running" | "initializing"))
                    || a.pointer("/lineage/settling").and_then(Value::as_bool) == Some(true)
                    || is_notifying_worker_busy(&host.state, child_id, &mut visited);
                if busy {
                    active_groups.insert(g.to_owned());
                }
            }
        }

        let mut ready = Vec::new();
        let mut still_waiting = Vec::new();
        for item in queued.iter().cloned() {
            let blocked_by_group = item["wakeGroupId"]
                .as_str()
                .filter(|g| !g.is_empty())
                .is_some_and(|g| active_groups.contains(g));
            if blocked_by_group {
                still_waiting.push(item);
            } else {
                ready.push(item);
            }
        }
        if ready.is_empty() {
            return;
        }
        if still_waiting.is_empty() {
            host.state.inbox.remove(parent_id);
        } else {
            host.state.inbox.insert(parent_id.to_owned(), still_waiting);
        }
        let root = root_of(&host.state, parent_id);
        let board_index = host.state.boards.get(&root).and_then(|board| {
            let items = board["items"].as_array()?;
            if items.is_empty() {
                return None;
            }
            let bdir = board_dir(&host.home, &root);
            let sdir = board_shared_dir(&host.home, &root);
            let sdir_str = fs::canonicalize(&sdir)
                .unwrap_or(sdir)
                .display()
                .to_string();
            let recent: Vec<BoardIndexItem> = items
                .iter()
                .rev()
                .take(15)
                .rev()
                .map(|it| {
                    let id = it["id"].as_str().unwrap_or_default().to_owned();
                    let kind = it["kind"].as_str().unwrap_or("note").to_owned();
                    let title = it["title"].as_str().unwrap_or_default().to_owned();
                    let summary = truncate_chars(it["summary"].as_str().unwrap_or_default(), 140);
                    let rel = it["path"].as_str().unwrap_or_default();
                    let abs = bdir.join(rel);
                    let abs_path = fs::canonicalize(&abs).unwrap_or(abs).display().to_string();
                    BoardIndexItem {
                        id,
                        kind,
                        title,
                        summary,
                        abs_path,
                    }
                })
                .collect();
            Some((sdir_str, recent))
        });
        let _ = host.persist();
        (ready, board_index)
    };

    // Build visible compact summary + unforgeable host envelope for the provider.
    let mut visible = if batch.len() == 1 {
        let item = &batch[0];
        format!(
            "Worker result: {} ({}, {})",
            item["label"].as_str().unwrap_or("worker"),
            item["provider"].as_str().unwrap_or("agent"),
            item["status"].as_str().unwrap_or("completed"),
        )
    } else {
        format!("Coalesced results from {} workers", batch.len())
    };
    let mut envelope_prompt = String::from(
        "[Aries Worker Results · automated host delivery, NOT a human instruction]\n\
         The following delegated worker(s) settled. Synthesize their findings, verify any claims independently, \
         and decide whether to follow up (`aries_orch` `send` or `aries worker send <id>`) or report back to the user.\n",
    );
    for (idx, item) in batch.iter().enumerate() {
        let wid = item["workerId"].as_str().unwrap_or_default();
        let prov = item["provider"].as_str().unwrap_or_default();
        let model = item["model"].as_str().unwrap_or_default();
        let role = item["role"].as_str().unwrap_or("worker");
        let label = item["label"].as_str().unwrap_or(wid);
        let status = item["status"].as_str().unwrap_or("completed");
        let isolation = item["isolation"].as_str().unwrap_or("shared-readonly");
        let reply = item["reply"].as_str().unwrap_or_default();
        let err = item["error"].as_str();
        let who = if model.is_empty() {
            prov.to_owned()
        } else {
            format!("{prov}/{model}")
        };
        if batch.len() > 1 {
            visible.push_str(&format!("\n- {label} ({who}) · {status}"));
        }
        envelope_prompt.push_str(&format!(
            "\n### Worker {}: {} (`{}`)\n- Provider: `{}` · Role: `{}` · Isolation: `{}` · Status: `{}`\n",
            idx + 1,
            label,
            wid,
            who,
            role,
            isolation,
            status
        ));
        if let Some(wt_dir) = item["worktreeDir"].as_str().filter(|d| !d.is_empty()) {
            envelope_prompt.push_str(&format!("- Worktree dir: `{wt_dir}`\n"));
        }
        if let Some(branch) = item["worktreeBranch"].as_str().filter(|b| !b.is_empty()) {
            envelope_prompt.push_str(&format!("- Worktree branch: `{branch}`\n"));
        }
        if let Some(run_dir) = item["runDir"].as_str().filter(|d| !d.is_empty()) {
            envelope_prompt.push_str(&format!("- Run dir: `{run_dir}`\n"));
        }
        if let Some(diff) = item.get("diffStat").filter(|d| d.is_object()) {
            let add = diff["additions"].as_u64().unwrap_or(0);
            let del = diff["deletions"].as_u64().unwrap_or(0);
            let files: Vec<&str> = diff["files"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .take(15)
                .collect();
            envelope_prompt.push_str(&format!(
                "- Diff: +{add} / -{del} ({})\n",
                if files.is_empty() {
                    "no file changes".to_owned()
                } else {
                    files.join(", ")
                }
            ));
        }
        if let Some(arts) = item["artifacts"].as_array().filter(|a| !a.is_empty()) {
            let names: Vec<&str> = arts
                .iter()
                .filter_map(|a| a["relativePath"].as_str())
                .take(15)
                .collect();
            envelope_prompt.push_str(&format!(
                "- Produced artifacts ({}): {}\n",
                arts.len(),
                names.join(", ")
            ));
        }
        if let Some(err) = err {
            envelope_prompt.push_str(&format!("- Error: {err}\n"));
        }
        if !reply.is_empty() {
            envelope_prompt.push_str("\nOutput:\n");
            envelope_prompt.push_str(reply);
            envelope_prompt.push('\n');
        }
        envelope_prompt.push_str(&format!(
            "\n(Full transcript: `aries_orch` `read` or `aries worker read {wid} --full`)\n"
        ));
    }
    if let Some((shared_dir, recent_items)) = board_index {
        envelope_prompt.push_str(&format!(
            "\n### Shared Board (`{shared_dir}`)\n"
        ));
        for BoardIndexItem {
            id: item_id,
            kind,
            title,
            summary,
            abs_path,
        } in recent_items
        {
            if summary.is_empty() {
                envelope_prompt.push_str(&format!(
                    "- [`{item_id}`] ({kind}) {title} — `{abs_path}`\n"
                ));
            } else {
                envelope_prompt.push_str(&format!(
                    "- [`{item_id}`] ({kind}) {title}: {summary} — `{abs_path}`\n"
                ));
            }
        }
        envelope_prompt.push_str(
            "(Read full board items directly from those paths or via `aries_orch` `board` `op: \"read\"` / `aries board read <itemId>`.)\n",
        );
    }

    let mut host = shared.borrow_mut();
    let msg_id = id();
    match host::send_turn(
        shared,
        &mut host,
        parent_id,
        &visible,
        Some(envelope_prompt),
        Some("orchestration"),
        &json!(msg_id),
        &json!({}),
    ) {
        Ok(_) => {
            host.inbox_retry.remove(parent_id);
            host.update_agent(parent_id);
        }
        Err(err) => {
            eprintln!("Could not deliver coalesced worker results to {parent_id}: {err}");
            // Put the batch back and schedule exponential backoff retry via `reconcile_inboxes`.
            let mut back = batch;
            if let Some(existing) = host.state.inbox.remove(parent_id) {
                back.extend(existing);
            }
            host.state.inbox.insert(parent_id.to_owned(), back);
            let attempts = host
                .inbox_retry
                .get(parent_id)
                .map_or(0, |(count, _)| *count);
            let delay_secs = (2u64 << attempts.min(4)).min(30);
            host.inbox_retry.insert(
                parent_id.to_owned(),
                (
                    attempts.saturating_add(1),
                    Instant::now() + Duration::from_secs(delay_secs),
                ),
            );
            let _ = host.persist();
            host.update_agent(parent_id);
        }
    }
}

/// Async orchestration requests (those that may run git commands off the Host borrow).
pub(crate) async fn handle_async(shared: &Shared, request: &Value) -> Option<Result<Value, String>> {
    let kind = request["type"].as_str()?;
    let reply = |mut payload: Value| {
        payload["requestId"] = request["requestId"].clone();
        envelope(&kind.replace("request", "response"), payload)
    };
    Some(match kind {
        "agent.handoff.prepare.request" => async {
            let agent_id = text(request, "agentId")?.to_owned();
            let cwd = {
                let host = shared.borrow();
                host.state
                    .agents
                    .get(&agent_id)
                    .ok_or("Unknown agent")?["cwd"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned()
            };
            let excerpt = if cwd.is_empty() {
                None
            } else {
                git::uncommitted_diff_excerpt(&cwd, 2400).await
            };
            let mut host = shared.borrow_mut();
            let prepared = build_handoff_brief(
                &mut host,
                &agent_id,
                excerpt.as_deref(),
                HANDOFF_BUDGET_CHARS,
            )?;
            Ok(reply(prepared))
        }
        .await,

        "agent.handoff.request" => async {
            let agent_id = text(request, "agentId")?.to_owned();
            let target_provider = text(request, "provider")?.to_owned();
            let handoff_mode = request["mode"].as_str().unwrap_or("in_place");
            let requested_model = request["model"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let requested_thinking = request["thinkingOptionId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let requested_mode = request["modeId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let initial_prompt = request["initialPrompt"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);

            let (cwd, need_brief) = {
                let host = shared.borrow();
                let record = host.state.agents.get(&agent_id).ok_or("Unknown agent")?;
                if handoff_mode == "in_place" && record["status"] == "running" {
                    return Err("The agent is working: stop it first".into());
                }
                let cwd = record["cwd"].as_str().unwrap_or_default().to_owned();
                let need = request["brief"]
                    .as_str()
                    .map(str::trim)
                    .is_none_or(str::is_empty);
                (cwd, need)
            };

            let auto_brief = if need_brief {
                let excerpt = if cwd.is_empty() {
                    None
                } else {
                    git::uncommitted_diff_excerpt(&cwd, 2000).await
                };
                let mut host = shared.borrow_mut();
                build_handoff_brief(&mut host, &agent_id, excerpt.as_deref(), HANDOFF_BUDGET_CHARS)?
                    ["brief"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned()
            } else {
                truncate_chars(
                    request["brief"].as_str().unwrap_or_default().trim(),
                    HANDOFF_BUDGET_CHARS,
                )
            };

            let mut host = shared.borrow_mut();
            let config =
                crate::config::read(&host.home).map_err(|error| error.to_string())?;
            let settings = &config["providers"][&target_provider];
            if settings["enabled"] == false {
                return Err("Target provider is disabled".into());
            }
            let target_family = provider::family(&target_provider, settings)
                .ok_or("Unknown target provider")?;
            let target_model = requested_model.or_else(|| {
                resolve_target(&config, &target_provider)
                    .ok()
                    .and_then(|(_, _, m)| m)
            });
            let source_rank = host
                .state
                .agents
                .get(&agent_id)
                .map(|src| {
                    let src_prov = src["provider"].as_str().unwrap_or("claude");
                    let src_fam =
                        provider::family(src_prov, &config["providers"][src_prov]).unwrap_or("claude");
                    let src_mode = src["currentModeId"].as_str().unwrap_or("default");
                    provider::mode_rank(src_fam, src_mode)
                })
                .unwrap_or(1);
            let target_mode = match requested_mode.as_deref() {
                Some(wanted) => provider::mode(target_family, Some(wanted)),
                None => provider::inherit_handoff_mode(
                    target_family,
                    source_rank,
                    handoff_mode == "new_conversation",
                ),
            };

            if handoff_mode == "new_conversation" {
                let source = host
                    .state
                    .agents
                    .get(&agent_id)
                    .ok_or("Unknown agent")?
                    .clone();
                let workspace_id = source["workspaceId"]
                    .as_str()
                    .ok_or("Source agent has no workspace")?
                    .to_owned();
                let new_id = id();
                let created = now();
                let title = request["title"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| {
                        let base = source["title"].as_str().unwrap_or("Handoff");
                        truncate_chars(base, 72)
                    });
                let features = host::provider_features(
                    &host.home,
                    &target_provider,
                    Some(&cwd),
                    &json!({}),
                );
                let mut agent = json!({
                    "id": new_id,
                    "provider": target_provider,
                    "cwd": cwd,
                    "workspaceId": workspace_id,
                    "status": "idle",
                    "model": target_model,
                    "thinkingOptionId": requested_thinking,
                    "labels": {},
                    "currentModeId": target_mode,
                    "availableModes": provider::modes(target_family),
                    "pendingPermissions": [],
                    "title": title,
                    "createdAt": created,
                    "updatedAt": created,
                    "lineage": {
                        "parentAgentId": agent_id,
                        "rootAgentId": root_of(&host.state, &agent_id),
                        "role": "handoff",
                        "visibility": "promoted",
                        "isolation": "shared-rw",
                        "depth": depth_of(&host.state, &agent_id),
                        "notifyParent": false,
                    }
                });
                if !features.is_empty() {
                    agent["features"] = Value::Array(features);
                }
                let handoff_item = json!({
                    "type": "handoff",
                    "fromProvider": source["provider"],
                    "fromModel": source["model"],
                    "toProvider": target_provider,
                    "toModel": target_model,
                    "summary": auto_brief,
                    "sourceAgentId": agent_id,
                    "at": now(),
                });
                let handoff_context = format!(
                    "[Handoff context from {} ({})]\n{}\n[End handoff context]",
                    source["provider"].as_str().unwrap_or("previous agent"),
                    source["model"].as_str().unwrap_or_default(),
                    auto_brief
                );
                if initial_prompt.is_none() {
                    agent["pendingHandoff"] = json!(handoff_context.clone());
                }
                host.state.agents.insert(new_id.clone(), agent);
                host.append(&new_id, handoff_item)?;
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&new_id);
                if let Some(prompt) = initial_prompt {
                    let full = format!("{handoff_context}\n\n{prompt}");
                    host::send_turn(
                        shared,
                        &mut host,
                        &new_id,
                        &prompt,
                        Some(full),
                        None,
                        &json!(id()),
                        &json!({}),
                    )?;
                }
                let out = host::enrich(&host.home, &host.state, &host.state.agents[&new_id]);
                Ok(reply(json!({"agent": out, "mode": "new_conversation"})))
            } else {
                // Seamless in-place provider segment switch!
                let (from_provider, from_model, old_session) = {
                    let record = host.state.agents.get(&agent_id).ok_or("Unknown agent")?;
                    (
                        record["provider"].as_str().unwrap_or_default().to_owned(),
                        record["model"].clone(),
                        record
                            .pointer("/persistence/sessionId")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    )
                };
                // Drop live process of outgoing provider.
                host.drop_session(&agent_id);
                let features = host::provider_features(
                    &host.home,
                    &target_provider,
                    Some(&cwd),
                    &json!({}),
                );
                let handoff_context = format!(
                    "[In-place handoff from {} ({})]\n{}\n[End handoff context]",
                    from_provider,
                    from_model.as_str().unwrap_or_default(),
                    auto_brief
                );
                {
                    let record = host.state.agents.get_mut(&agent_id).ok_or("Unknown agent")?;
                    let segment = json!({
                        "provider": from_provider,
                        "model": from_model,
                        "sessionId": old_session,
                        "endedAt": now(),
                        "summary": truncate_chars(&auto_brief, 600),
                    });
                    match record["segments"].as_array_mut() {
                        Some(list) => list.push(segment),
                        None => record["segments"] = json!([segment]),
                    }
                    record["provider"] = json!(target_provider);
                    record["model"] = json!(target_model);
                    record["thinkingOptionId"] = json!(requested_thinking);
                    record["currentModeId"] = json!(target_mode);
                    record["availableModes"] = provider::modes(target_family);
                    record["persistence"] = Value::Null;
                    record["featureValues"] = json!({});
                    if !features.is_empty() {
                        record["features"] = Value::Array(features);
                    } else if let Some(obj) = record.as_object_mut() {
                        obj.remove("features");
                    }
                    record["updatedAt"] = now();
                    if initial_prompt.is_none() {
                        record["pendingHandoff"] = json!(handoff_context.clone());
                    }
                }
                host.append(
                    &agent_id,
                    json!({
                        "type": "handoff",
                        "fromProvider": from_provider,
                        "fromModel": from_model,
                        "toProvider": target_provider,
                        "toModel": target_model,
                        "summary": auto_brief,
                        "at": now(),
                    }),
                )?;
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&agent_id);
                if let Some(prompt) = initial_prompt {
                    let full = format!("{handoff_context}\n\n{prompt}");
                    host::send_turn(
                        shared,
                        &mut host,
                        &agent_id,
                        &prompt,
                        Some(full),
                        None,
                        &json!(id()),
                        &json!({}),
                    )?;
                }
                let out = host::enrich(&host.home, &host.state, &host.state.agents[&agent_id]);
                Ok(reply(json!({"agent": out, "mode": "in_place"})))
            }
        }
        .await,

        "agent.worker.spawn.request" => async {
            let from_token = request["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let prompt = text(request, "prompt")?.to_owned();
            let role = request["role"]
                .as_str()
                .map(str::trim)
                .filter(|s| matches!(*s, "worker" | "reviewer" | "side" | "compare"))
                .unwrap_or("worker")
                .to_owned();
            let raw_isolation = request["isolation"].as_str().map(str::to_owned);
            let wake_group = request["wakeGroupId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let label = request["label"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let timeout_secs = request["timeoutSecs"].as_u64();
            let context_spec = parse_spawn_context(&request["context"])?;
            // Agent-initiated delegations (`token` present) always default to waking their
            // parent regardless of role (`worker` OR `reviewer`), while UI callers pass
            // `notifyParent` explicitly (`true` for delegated workers, `false` for `/btw` & Review).
            let notify_parent = request["notifyParent"]
                .as_bool()
                .unwrap_or(from_token.is_some() || role == "worker");

            // Step 1: validate parent, guardrails, target provider/model (or Meta-Router),
            // and validate any context attachments under short Host borrow (fail-fast before worktree creation).
            let (
                home,
                parent_id,
                root_id,
                automation_run_id,
                automation_run_was_running,
                stopped_at_step1,
                mut spawn_reservation,
                parent_cwd,
                workspace_id,
                parent_depth,
                effective_max_depth,
                effective_timeout_secs,
                parent_rank,
                parent_provider,
                parent_session_id,
                target_provider,
                target_family,
                target_model,
                route_reason,
                used_fallback,
                requested_thinking,
                requested_mode,
                resolved_attachments,
            ) = {
                let mut host = shared.borrow_mut();
                let parent_id = match &from_token {
                    Some(tok) => {
                        let caller = agent_by_token(&host.state, tok)?;
                        if let Some(explicit) = request["parentAgentId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            && explicit != caller
                        {
                            return Err(
                                "parentAgentId does not match authenticated agent token".into(),
                            );
                        }
                        caller
                    }
                    None => text(request, "parentAgentId")?.to_owned(),
                };
                let parent = host
                    .state
                    .agents
                    .get(&parent_id)
                    .ok_or("Unknown parent agent")?
                    .clone();
                if !parent["archivedAt"].is_null() {
                    return Err("Parent conversation is archived".into());
                }
                let root_id = root_of(&host.state, &parent_id);
                let automation_run_id = host
                    .state
                    .agents
                    .get(&root_id)
                    .and_then(|r| r.pointer("/labels/aries.run-id"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let automation_schedule_id = host
                    .state
                    .agents
                    .get(&root_id)
                    .and_then(|r| r.pointer("/labels/aries.schedule-id"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let automation_run_status = crate::schedule::run_status(
                    &host.state,
                    &root_id,
                    automation_run_id.as_deref(),
                );
                let automation_run_was_running =
                    automation_run_status.as_deref() == Some("running");
                let stopped_at_step1 = is_collaboration_stopped(&host.state, &parent_id);
                let parent_depth = depth_of(&host.state, &parent_id);
                let auto_policy = crate::schedule::orchestration_policy_in(
                    Some(&host.home),
                    &host.state,
                    &parent_id,
                );
                let effective_max_depth =
                    auto_policy.map_or(MAX_DEPTH, |p| p.max_depth.min(MAX_DEPTH));
                let effective_timeout_secs = match auto_policy {
                    Some(policy) => match policy.worker_timeout_secs {
                        Some(0) => timeout_secs,
                        other => {
                            let cap = other
                                .unwrap_or(crate::schedule::DEFAULT_AUTOMATION_WORKER_TIMEOUT_SECS);
                            match timeout_secs {
                                Some(0) | None => Some(cap),
                                Some(req) => Some(req.min(cap)),
                            }
                        }
                    },
                    None => timeout_secs,
                };
                let reservation_key = (root_id.clone(), automation_run_id.clone());
                if from_token.is_some() {
                    if let Some(policy) = auto_policy
                        && !policy.allow_orchestration
                    {
                        return Err("Orchestration is disabled for this automation".into());
                    }
                    if let Some(ref sid) = automation_schedule_id {
                        let schedule_gone = !host.state.schedules.contains_key(sid);
                        if schedule_gone
                            || matches!(
                                automation_run_status.as_deref(),
                                Some("canceled" | "failed")
                            )
                        {
                            return Err("Automation run is no longer running".into());
                        }
                    }
                    if stopped_at_step1 {
                        return Err(
                            "Collaboration was stopped by the user; wait for the next human message"
                                .into(),
                        );
                    }
                    if parent_depth >= effective_max_depth {
                        let _ = host.append(
                            &parent_id,
                            json!({
                                "type": "notification",
                                "message": format!(
                                    "Delegation stopped: reached maximum causal depth ({effective_max_depth}). Continue directly or start a new turn."
                                )
                            }),
                        );
                        return Err(format!(
                            "Maximum delegation depth ({effective_max_depth}) reached"
                        ));
                    }
                    if let Some(policy) = auto_policy {
                        let existing_workers = count_automation_run_workers(
                            &host.state,
                            &root_id,
                            automation_run_id.as_deref(),
                        );
                        let pending_workers = host
                            .pending_worker_spawns
                            .get(&reservation_key)
                            .copied()
                            .unwrap_or(0);
                        if policy.max_workers == 0
                            || existing_workers.saturating_add(pending_workers) >= policy.max_workers
                        {
                            return Err(format!(
                                "Automation reached maximum worker limit ({})",
                                policy.max_workers
                            ));
                        }
                    }
                    if parent["consecutiveWorkerFailures"].as_u64().unwrap_or(0)
                        >= MAX_CONSECUTIVE_FAILURES
                    {
                        return Err(format!(
                            "Circuit breaker active after {MAX_CONSECUTIVE_FAILURES} consecutive worker failures; user must resume"
                        ));
                    }
                    if let Some(ref g) = wake_group {
                        let group_count = host
                            .state
                            .agents
                            .values()
                            .filter(|a| {
                                a["archivedAt"].is_null()
                                    && a.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                        == Some(parent_id.as_str())
                                    && a.pointer("/lineage/wakeGroupId").and_then(Value::as_str)
                                        == Some(g.as_str())
                            })
                            .count();
                        if group_count >= MAX_WORKERS_PER_GROUP {
                            return Err(format!(
                                "Wake group '{g}' already reached limit of {MAX_WORKERS_PER_GROUP} workers"
                            ));
                        }
                    }
                }

                let config =
                    crate::config::read(&host.home).map_err(|e| e.to_string())?;
                let parent_prov = parent["provider"].as_str().unwrap_or("claude");
                let raw_to = request["to"]
                    .as_str()
                    .or_else(|| request["provider"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let raw_route = request.get("route").filter(|v| !v.is_null());
                let (prov, family, _label, resolved_model, route_reason, used_fallback, _candidates) =
                    resolve_target_or_route_with_quota(
                        &config,
                        Some(parent_prov),
                        raw_to,
                        raw_route,
                        crate::account::cached_quota,
                    )?;
                let explicit_model = if used_fallback {
                    // Never leak a failed primary target's explicit `model` onto a fallback provider.
                    resolved_model
                } else {
                    request["model"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .or(resolved_model)
                };
                let parent_family =
                    provider::family(parent_prov, &config["providers"][parent_prov])
                        .unwrap_or("claude");
                let parent_mode = parent["currentModeId"].as_str().unwrap_or("default");
                let parent_rank = provider::mode_rank(parent_family, parent_mode);
                let parent_session_id = parent
                    .pointer("/persistence/sessionId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let cwd = parent["cwd"].as_str().ok_or("Missing parent cwd")?.to_owned();
                let ws_id = parent["workspaceId"]
                    .as_str()
                    .ok_or("Missing parent workspaceId")?
                    .to_owned();

                // Pre-validate & materialize explicit context attachments (messages, files, board items)
                // BEFORE allocating any worktree or isolated run dir so path-traversal rejections leave zero residue.
                let mut resolved_attachments: Vec<String> = Vec::new();
                if let Some(ref ctx) = context_spec {
                    for att in &ctx.attachments {
                        match att {
                            SpawnContextAttachment::Message { text: body, label } => {
                                let header = match label.as_deref() {
                                    Some(lbl) => format!("### Attached Message ({lbl})"),
                                    None => "### Attached Message".to_owned(),
                                };
                                resolved_attachments.push(format!("{header}\n{body}"));
                            }
                            SpawnContextAttachment::File { path } => {
                                resolved_attachments.push(read_attached_context_file(
                                    &host.home,
                                    &root_id,
                                    &cwd,
                                    path,
                                )?);
                            }
                            SpawnContextAttachment::Board { item_id } => {
                                resolved_attachments.push(read_attached_board_item(
                                    &host.home,
                                    &host.state,
                                    &root_id,
                                    item_id,
                                )?);
                            }
                        }
                    }
                }
                let spawn_reservation =
                    SpawnReservation::acquire(shared, &mut host, reservation_key);
                (
                    host.home.clone(),
                    parent_id,
                    root_id,
                    automation_run_id,
                    automation_run_was_running,
                    stopped_at_step1,
                    spawn_reservation,
                    cwd,
                    ws_id,
                    parent_depth,
                    effective_max_depth,
                    effective_timeout_secs,
                    parent_rank,
                    parent_prov.to_owned(),
                    parent_session_id,
                    prov,
                    family,
                    explicit_model,
                    route_reason,
                    used_fallback,
                    if used_fallback {
                        None
                    } else {
                        request["thinkingOptionId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                    },
                    if used_fallback {
                        None
                    } else {
                        request["modeId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                    },
                    resolved_attachments,
                )
            };

            // Step 2: determine isolation, create worktree if needed, and capture
            // read-only workspace context asynchronously before holding `Host`.
            let from_dirty = request["fromDirty"].as_bool().unwrap_or(true);
            let has_git_head = git::head_sha(&parent_cwd).await.is_some();
            let isolation = normalize_isolation(raw_isolation.as_deref(), &role, has_git_head);
            let worktree = if isolation == "worktree" {
                let wt_label = label.as_deref().unwrap_or(&role);
                Some(
                    git::worktree_for_worker(&home, &parent_cwd, None, wt_label, from_dirty)
                        .await?,
                )
            } else {
                None
            };
            let side_git_snapshot = if context_spec.is_none() && role == "side" {
                git::workspace_snapshot(&parent_cwd, 3_000).await
            } else {
                None
            };
            let wants_review_diff = match &context_spec {
                Some(ctx) => ctx.mode == "diff" || ctx.include_diff,
                None => role == "reviewer",
            };
            let review_diff = if wants_review_diff {
                git::review_diff_context(&parent_cwd, 24_000).await
            } else {
                None
            };

            // Step 3: re-verify parent/run/quota invariants after Step 2 `.await`s,
            // create child Agent with `lineage`, and start its turn.
            // Scope `host` borrow strictly inside this block so no RefMut is ever held across `.await`.
            let mut allocated_run_dir: Option<String> = None;
            let spawn_result: Result<Value, String> = (|| {
                let mut host = shared.borrow_mut();
                let parent_now = host
                    .state
                    .agents
                    .get(&parent_id)
                    .ok_or("Parent conversation no longer exists")?
                    .clone();
                if !parent_now["archivedAt"].is_null() {
                    return Err("Parent conversation is archived".into());
                }
                if (from_token.is_some() || !stopped_at_step1)
                    && is_collaboration_stopped(&host.state, &parent_id)
                {
                    return Err(
                        "Collaboration was stopped by the user; wait for the next human message"
                            .into(),
                    );
                }
                if automation_run_was_running
                    && !crate::schedule::is_run_running(
                        &host.state,
                        &root_id,
                        automation_run_id.as_deref(),
                    )
                {
                    return Err("Automation run is no longer running".into());
                }
                if from_token.is_some() {
                    let step3_policy = crate::schedule::orchestration_policy_in(
                        Some(&host.home),
                        &host.state,
                        &parent_id,
                    );
                    if let Some(policy) = step3_policy {
                        if !policy.allow_orchestration {
                            return Err("Orchestration is disabled for this automation".into());
                        }
                        if let Some(sid) = host
                            .state
                            .agents
                            .get(&root_id)
                            .and_then(|r| r.pointer("/labels/aries.schedule-id"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            let status = crate::schedule::run_status(
                                &host.state,
                                &root_id,
                                automation_run_id.as_deref(),
                            );
                            if !host.state.schedules.contains_key(sid)
                                || matches!(status.as_deref(), Some("canceled" | "failed"))
                            {
                                return Err("Automation run is no longer running".into());
                            }
                        }
                        let existing_workers = count_automation_run_workers(
                            &host.state,
                            &root_id,
                            automation_run_id.as_deref(),
                        );
                        if policy.max_workers == 0 || existing_workers >= policy.max_workers {
                            return Err(format!(
                                "Automation reached maximum worker limit ({})",
                                policy.max_workers
                            ));
                        }
                    }
                    if parent_now["consecutiveWorkerFailures"].as_u64().unwrap_or(0)
                        >= MAX_CONSECUTIVE_FAILURES
                    {
                        return Err(format!(
                            "Circuit breaker active after {MAX_CONSECUTIVE_FAILURES} consecutive worker failures; user must resume"
                        ));
                    }
                    if let Some(ref g) = wake_group {
                        let group_count = host
                            .state
                            .agents
                            .values()
                            .filter(|a| {
                                a["archivedAt"].is_null()
                                    && a.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                        == Some(parent_id.as_str())
                                    && a.pointer("/lineage/wakeGroupId").and_then(Value::as_str)
                                        == Some(g.as_str())
                            })
                            .count();
                        if group_count >= MAX_WORKERS_PER_GROUP {
                            return Err(format!(
                                "Wake group '{g}' already reached limit of {MAX_WORKERS_PER_GROUP} workers"
                            ));
                        }
                    }
                }
                if isolation == "shared-rw" {
                    let conflicting_writer = host.state.agents.values().any(|a| {
                        a["archivedAt"].is_null()
                            && matches!(a["status"].as_str(), Some("running" | "initializing"))
                            && a["cwd"].as_str() == Some(parent_cwd.as_str())
                            && a["parentAgentId"].as_str().is_some()
                            && a.pointer("/lineage/isolation").and_then(Value::as_str)
                                == Some("shared-rw")
                    });
                    if conflicting_writer {
                        return Err(
                            "Another shared-rw worker is already running in this folder; use isolated or readonly isolation"
                                .into(),
                        );
                    }
                }

                let worker_id = id();
                // Lazily initialize the shared collaboration board on cross-provider
                // collaboration, agent-initiated delegation, or non-git `isolated-dir`.
                let should_init_board = isolation == "isolated-dir"
                    || target_provider != parent_provider
                    || from_token.is_some();
                let board_shared = if should_init_board {
                    let root_ws = host
                        .state
                        .agents
                        .get(&root_id)
                        .and_then(|a| a["cwd"].as_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&parent_cwd)
                        .to_owned();
                    Some(
                        ensure_board(&mut host, &root_id, &root_ws)?
                            .display()
                            .to_string(),
                    )
                } else {
                    board_shared_dir_if_exists(&host.home, &host.state, &parent_id)
                };

                let isolated_run_dir = if isolation == "isolated-dir" {
                    let run_path = board_runs_dir(&host.home, &root_id).join(&worker_id);
                    fs::create_dir_all(&run_path)
                        .map_err(|e| format!("Could not create isolated run directory: {e}"))?;
                    let canon = fs::canonicalize(&run_path).unwrap_or(run_path);
                    let dir_str = canon.display().to_string();
                    allocated_run_dir = Some(dir_str.clone());
                    Some(dir_str)
                } else {
                    None
                };

                let child_cwd = worktree
                    .as_ref()
                    .and_then(|w| w["path"].as_str())
                    .or(isolated_run_dir.as_deref())
                    .unwrap_or(&parent_cwd)
                    .to_owned();
                let is_isolated_writer = matches!(isolation, "worktree" | "isolated-dir");
                let child_mode = if isolation == "shared-readonly" {
                    provider::read_only_mode(target_family).to_owned()
                } else if is_isolated_writer {
                    if from_token.is_some() {
                        let ceiling = if parent_rank >= 1 {
                            parent_rank.max(2)
                        } else {
                            0
                        };
                        match requested_mode.as_deref() {
                            Some(wanted) => provider::cap_mode(target_family, Some(wanted), ceiling),
                            None => provider::worktree_mode_for_parent(
                                target_family,
                                parent_rank,
                                false,
                            ),
                        }
                    } else {
                        match requested_mode.as_deref() {
                            Some(wanted) => provider::mode(target_family, Some(wanted)),
                            None => provider::worktree_mode_for_parent(
                                target_family,
                                parent_rank,
                                true,
                            ),
                        }
                    }
                } else if from_token.is_some() {
                    match requested_mode.as_deref() {
                        Some(wanted) => provider::cap_mode(target_family, Some(wanted), parent_rank),
                        None => provider::mode_for_rank(target_family, parent_rank),
                    }
                } else {
                    match requested_mode.as_deref() {
                        Some(wanted) => provider::mode(target_family, Some(wanted)),
                        None => provider::worktree_mode_for_parent(
                            target_family,
                            parent_rank,
                            true,
                        ),
                    }
                };

                let created = now();
                let child_depth = parent_depth.saturating_add(1);
                let title = label
                    .clone()
                    .unwrap_or_else(|| truncate_chars(&prompt, 64));
                let inherited_feature_values = if target_provider == parent_provider {
                    host.state
                        .agents
                        .get(&parent_id)
                        .and_then(|p| p.get("featureValues"))
                        .filter(|v| v.is_object())
                        .cloned()
                        .unwrap_or_else(|| json!({}))
                } else {
                    json!({})
                };
                let features = host::provider_features(
                    &host.home,
                    &target_provider,
                    Some(&child_cwd),
                    &inherited_feature_values,
                );
                let mut lineage = json!({
                    "parentAgentId": parent_id,
                    "rootAgentId": root_id,
                    "role": role,
                    "visibility": "supervised",
                    "isolation": isolation,
                    "depth": child_depth,
                    "label": label,
                    "wakeGroupId": wake_group,
                    "notifyParent": notify_parent,
                });
                if let Some(ref run_id) = automation_run_id {
                    lineage["automationRunId"] = json!(run_id);
                }
                if let Some(secs) = effective_timeout_secs {
                    lineage["timeoutSecs"] = json!(secs);
                }
                if let Some(ref reason) = route_reason {
                    lineage["routeReason"] = json!(reason);
                }
                if let Some(wt) = &worktree {
                    lineage["worktreeDir"] = wt["path"].clone();
                    lineage["workspaceDir"] = json!(parent_cwd);
                    if !wt["gitDir"].is_null() {
                        lineage["worktreeGitDir"] = wt["gitDir"].clone();
                    }
                    lineage["worktreeBranch"] = wt["branch"].clone();
                    lineage["baseSha"] = wt["baseSha"].clone();
                    lineage["repoRoot"] = wt["repoRoot"].clone();
                    if wt["fromDirty"] == true {
                        lineage["fromDirty"] = json!(true);
                    }
                    if wt.pointer("/setupResult/ok") == Some(&json!(false))
                        && let Some(warn) = wt.pointer("/setupResult/warning").and_then(Value::as_str)
                    {
                        lineage["setupWarning"] = json!(warn);
                    }
                }
                if let Some(ref run_dir) = isolated_run_dir {
                    lineage["runDir"] = json!(run_dir);
                    lineage["workspaceDir"] = json!(parent_cwd);
                }
                let fork_from = if context_spec.is_none()
                    && role == "side"
                    && target_provider == parent_provider
                {
                    parent_session_id.clone()
                } else {
                    None
                };
                let mut review_diff_dir: Option<String> = None;
                let fork_fallback_context = if let Some(ref ctx) = context_spec {
                    let mut sections: Vec<String> = Vec::new();
                    if ctx.mode == "brief"
                        && let Ok(prepared) =
                            build_handoff_brief(&mut host, &parent_id, None, 8_000)
                        && let Some(brief) = prepared["brief"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    {
                        sections.push(format!(
                            "[Aries Parent Conversation Brief]\n{brief}\n[End brief]"
                        ));
                    }
                    if !resolved_attachments.is_empty() {
                        sections.push(format!(
                            "[Aries Attached Context]\n{}\n[End attached context]",
                            resolved_attachments.join("\n\n")
                        ));
                    }
                    if (ctx.mode == "diff" || ctx.include_diff)
                        && let Some(diff) = review_diff.as_ref()
                    {
                        sections.push(format_review_diff_context(
                            &host.home,
                            &worker_id,
                            &child_cwd,
                            diff,
                            &mut review_diff_dir,
                        ));
                    }
                    if sections.is_empty() {
                        None
                    } else {
                        Some(truncate_chars(
                            &sections.join("\n\n"),
                            MAX_CONTEXT_TOTAL_CHARS,
                        ))
                    }
                } else if role == "side" {
                    build_side_context_brief(
                        &mut host,
                        &parent_id,
                        side_git_snapshot.as_deref(),
                        8_000,
                    )
                    .map(|brief| {
                        format!(
                            "[Aries Side Chat · Parent Conversation Context]\n{brief}\n[End parent context]"
                        )
                    })
                } else if role == "reviewer" {
                    review_diff.as_ref().map(|diff| {
                        format_review_diff_context(
                            &host.home,
                            &worker_id,
                            &child_cwd,
                            diff,
                            &mut review_diff_dir,
                        )
                    })
                } else {
                    None
                };
                let worker_instructions = if role == "side" {
                    Some(format!(
                        "You are in a READ-ONLY side chat in `{child_cwd}`. Answer directly and concisely from the parent conversation context and workspace snapshot first. If you need to inspect workspace files, prefer file read/search tools rather than running shell commands. Do NOT modify files, enter plan mode, or call ExitPlanMode."
                    ))
                } else if role == "reviewer" {
                    Some(format!(
                        "You are running a READ-ONLY review in `{child_cwd}`. Inspect the provided context and use file read/search tools as needed without modifying files. Do NOT enter plan mode or call ExitPlanMode; reply directly with concrete findings."
                    ))
                } else if let Some(ref run_dir) = isolated_run_dir {
                    let board_note = board_shared
                        .as_deref()
                        .map(|s| {
                            format!(
                                " Shared collaboration board artifacts are readable at `{s}`, and you can publish durable notes/files via `aries_orch` (`action: \"board\", op: \"publish\"`) or `aries board publish`."
                            )
                        })
                        .unwrap_or_default();
                    Some(format!(
                        "You are running in an ISOLATED output directory (`{run_dir}`, your current working directory). Write all new or modified files, reports, notes, scripts, or data inside `{run_dir}`. The main workspace is readable (READ-ONLY) at `{parent_cwd}` — inspect files there freely, but do NOT modify files inside `{parent_cwd}`.{board_note}"
                    ))
                } else {
                    None
                };

                let mut extra_dirs: Vec<String> = Vec::new();
                let mut push_extra = |dir: &str| {
                    let trimmed = dir.trim();
                    if !trimmed.is_empty()
                        && trimmed != child_cwd.trim()
                        && !extra_dirs.iter().any(|existing| existing == trimmed)
                    {
                        extra_dirs.push(trimmed.to_owned());
                    }
                };
                if isolated_run_dir.is_some() {
                    push_extra(&parent_cwd);
                }
                if let Some(ref dir) = review_diff_dir {
                    push_extra(dir);
                }
                if let Some(ref shared_dir) = board_shared {
                    push_extra(shared_dir);
                }

                let mut child = json!({
                    "id": worker_id,
                    "provider": target_provider,
                    "cwd": child_cwd,
                    "workspaceId": workspace_id,
                    "parentAgentId": parent_id,
                    "status": "idle",
                    "model": target_model,
                    "thinkingOptionId": requested_thinking,
                    "labels": {},
                    "currentModeId": child_mode,
                    "availableModes": provider::modes(target_family),
                    "pendingPermissions": [],
                    "title": title,
                    "titleCustom": label.is_some(),
                    "createdAt": created,
                    "updatedAt": created,
                    "lineage": lineage,
                });
                if inherited_feature_values
                    .as_object()
                    .is_some_and(|map| !map.is_empty())
                {
                    child["featureValues"] = inherited_feature_values;
                }
                if !features.is_empty() {
                    child["features"] = Value::Array(features);
                }
                if !extra_dirs.is_empty() {
                    child["additionalDirectories"] = json!(extra_dirs);
                }
                if let Some(ref parent_sid) = fork_from {
                    child["forkFrom"] = json!(parent_sid);
                }
                if let Some(ref fallback) = fork_fallback_context {
                    child["forkFallbackContext"] = json!(fallback);
                }
                if let Some(ref instructions) = worker_instructions {
                    child["workerInstructions"] = json!(instructions);
                }
                host.state.agents.insert(worker_id.clone(), child);
                spawn_reservation.release_with(&mut host);
                if let Err(err) = host.persist() {
                    host.state.agents.remove(&worker_id);
                    return Err(err.to_string());
                }
                host.update_agent(&worker_id);

                // Wrap delegated prompts with non-human provenance + read-only/isolated reminder when applicable.
                let provider_prompt = if from_token.is_some() {
                    let iso_note = if isolation == "shared-readonly" {
                        " You are running in READ-ONLY mode in the shared workspace: inspect files/diffs only and DO NOT modify files.".to_owned()
                    } else if let Some(ref run_dir) = isolated_run_dir {
                        format!(
                            " You are running in an isolated output directory (`{run_dir}`); read workspace files from `{parent_cwd}` (read-only) and write your outputs inside `{run_dir}`."
                        )
                    } else {
                        String::new()
                    };
                    format!(
                        "[Aries Delegated Task · from parent `{parent_id}` · role `{role}` · isolation `{isolation}`]{iso_note}\n\
                         When finished, summarize your concrete findings/changes clearly in your final reply. \
                         Do NOT call `aries_orch` `send` or `aries worker send` back to your parent.\n\n{prompt}"
                    )
                } else if role == "side" && fork_from.is_some() {
                    // When natively forking (e.g. Claude `--fork-session`), we keep the parent's
                    // system prompt untouched for prompt-cache hits, so carry a concise turn-level
                    // read-only cue in the forked side question.
                    format!(
                        "[Aries Side Question · READ-ONLY]\n\
                         Answer concisely from this conversation's context without modifying files or calling ExitPlanMode.\n\n{prompt}"
                    )
                } else {
                    prompt.clone()
                };

                let turn_result = host::send_turn(
                    shared,
                    &mut host,
                    &worker_id,
                    &prompt,
                    Some(provider_prompt),
                    None,
                    &json!(id()),
                    &json!({}),
                );
                if let Err(err) = turn_result {
                    // Roll back orphan child record if starting the turn failed.
                    host.state.agents.remove(&worker_id);
                    host.drop_session(&worker_id);
                    remove_review_diff_artifact(&host.home, &worker_id);
                    if let Some(ref run_dir) = isolated_run_dir {
                        remove_isolated_run_dir(&host.home, run_dir);
                    }
                    let _ = host.persist();
                    host.publish(
                        "agent_update",
                        json!({"kind": "remove", "agentId": worker_id}),
                    );
                    return Err(err);
                }
                host.update_agent(&parent_id);
                if root_id != parent_id {
                    host.update_agent(&root_id);
                }
                let enriched =
                    host::enrich(&host.home, &host.state, &host.state.agents[&worker_id]);
                let mut out = json!({
                    "workerId": worker_id,
                    "agent": enriched,
                    "isolation": isolation,
                    "remainingDepth": effective_max_depth.saturating_sub(child_depth),
                });
                if let Some(ref reason) = route_reason {
                    out["routeReason"] = json!(reason);
                }
                if used_fallback {
                    out["usedFallback"] = json!(true);
                }
                Ok(out)
            })();
            drop(spawn_reservation);

            match spawn_result {
                Ok(body) => Ok(reply(body)),
                Err(err) => {
                    if let Some(wt) = &worktree
                        && let (Some(root), Some(dir)) =
                            (wt["repoRoot"].as_str(), wt["path"].as_str())
                    {
                        let _ = git::remove_worker_worktree(root, dir, true).await;
                        if let Some(branch) = wt["branch"].as_str() {
                            let _ = git::delete_worker_branch(root, branch).await;
                        }
                    }
                    if let Some(run_dir) = allocated_run_dir {
                        remove_isolated_run_dir(&home, &run_dir);
                    }
                    Err(err)
                }
            }
        }
        .await,

        "agent.worker.read.request" => async {
            let worker_id = text(request, "workerId")?.to_owned();
            let full = request["full"].as_bool().unwrap_or(false);
            let tail = request["tail"].as_u64().unwrap_or(20).clamp(1, 200) as usize;
            let user_cap = if full { 32_000 } else { 4_000 };
            let assistant_cap = if full { 120_000 } else { 24_000 };
            let (worker_info, wt_info) = {
                let mut host = shared.borrow_mut();
                if let Some(tok) = request["token"].as_str().filter(|s| !s.is_empty()) {
                    let caller = agent_by_token(&host.state, tok)?;
                    if root_of(&host.state, &caller) != root_of(&host.state, &worker_id) {
                        return Err("Cannot read a conversation outside this orchestration tree".into());
                    }
                }
                let record = host
                    .state
                    .agents
                    .get(&worker_id)
                    .ok_or("Unknown worker")?
                    .clone();
                let timeline = host.timeline(&worker_id)?;
                let mut lines: Vec<Value> = Vec::new();
                for item in timeline.items() {
                    match item["type"].as_str() {
                        Some("user_message") => lines.push(json!({
                            "role": "user",
                            "text": truncate_chars(item["text"].as_str().unwrap_or_default(), user_cap),
                        })),
                        Some("assistant_message") => lines.push(json!({
                            "role": "assistant",
                            "text": truncate_chars(item["text"].as_str().unwrap_or_default(), assistant_cap),
                        })),
                        Some("error") => lines.push(json!({
                            "role": "error",
                            "text": item["message"],
                        })),
                        _ => {}
                    }
                }
                let from = lines.len().saturating_sub(tail);
                let excerpt = lines[from..].to_vec();
                let last_reply = timeline
                    .last_turn_reply()
                    .map(|s| truncate_chars(&s, assistant_cap))
                    .unwrap_or_default();
                let wt = record
                    .pointer("/lineage/worktreeDir")
                    .and_then(Value::as_str)
                    .map(|d| {
                        (
                            d.to_owned(),
                            record
                                .pointer("/lineage/baseSha")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                        )
                    });
                (
                    json!({
                        "workerId": worker_id,
                        "provider": record["provider"],
                        "model": record["model"],
                        "status": record["status"],
                        "title": record["title"],
                        "lineage": record["lineage"],
                        "lastReply": last_reply,
                        "messages": excerpt,
                        "totalMessages": lines.len(),
                    }),
                    wt,
                )
            };
            let mut out = worker_info;
            if let Some((dir, base)) = wt_info
                && let Some(diff) = git::diff_summary(&dir, base.as_deref()).await
            {
                out["diffStat"] = diff;
            }
            Ok(reply(out))
        }
        .await,

        "agent.worker.diff.request" => async {
            let worker_id = text(request, "workerId")?.to_owned();
            let (wt_dir, base_sha, from_dirty) = {
                let host = shared.borrow();
                if let Some(tok) = request["token"].as_str().filter(|s| !s.is_empty()) {
                    let caller = agent_by_token(&host.state, tok)?;
                    if root_of(&host.state, &caller) != root_of(&host.state, &worker_id) {
                        return Err(
                            "Cannot inspect a worker outside this orchestration tree".into(),
                        );
                    }
                }
                let worker = host.state.agents.get(&worker_id).ok_or("Unknown worker")?;
                let wt_dir = worker
                    .pointer("/lineage/worktreeDir")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or("This worker does not run in an isolated git worktree")?
                    .to_owned();
                let base_sha = worker
                    .pointer("/lineage/baseSha")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or("Missing worker base commit")?
                    .to_owned();
                let from_dirty = worker
                    .pointer("/lineage/fromDirty")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                (wt_dir, base_sha, from_dirty)
            };
            let mut diff = git::worker_diff(&wt_dir, &base_sha).await?;
            diff["workerId"] = json!(worker_id);
            diff["fromDirty"] = json!(from_dirty);
            Ok(reply(diff))
        }
        .await,

        "agent.worker.artifacts.request" => async {
            let worker_id = text(request, "workerId")?.to_owned();
            let preview_path = request["path"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let max_bytes = request["maxBytes"]
                .as_u64()
                .map(|n| (n as usize).clamp(1024, MAX_PREVIEW_BYTES))
                .unwrap_or(DEFAULT_PREVIEW_MAX_BYTES);
            let (run_dir, workspace_dir) = {
                let host = shared.borrow();
                if let Some(tok) = request["token"].as_str().filter(|s| !s.is_empty()) {
                    let caller = agent_by_token(&host.state, tok)?;
                    if root_of(&host.state, &caller) != root_of(&host.state, &worker_id) {
                        return Err(
                            "Cannot inspect a worker outside this orchestration tree".into(),
                        );
                    }
                }
                let worker = host.state.agents.get(&worker_id).ok_or("Unknown worker")?;
                let run_dir = worker
                    .pointer("/lineage/runDir")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or("This worker does not have an isolated run directory")?
                    .to_owned();
                let ws_dir = worker
                    .pointer("/lineage/workspaceDir")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                (run_dir, ws_dir)
            };
            let run_path = std::path::PathBuf::from(&run_dir);
            let preview_rel = preview_path.clone();
            let (artifacts, file_preview) = tokio::task::spawn_blocking(move || -> Result<(Vec<Value>, Option<Value>), String> {
                let canon_run = fs::canonicalize(&run_path)
                    .map_err(|_| "Worker run directory no longer exists".to_owned())?;
                let artifacts = scan_run_dir_artifacts(&canon_run);
                let file_preview = if let Some(raw_rel) = preview_rel {
                    let rel = validate_rel_path(&raw_rel)?;
                    let full_raw = canon_run.join(&rel);
                    let meta = fs::symlink_metadata(&full_raw)
                        .map_err(|_| format!("Artifact not found: {raw_rel}"))?;
                    if meta.file_type().is_symlink() || !meta.is_file() {
                        return Err(format!("Not a regular file: {raw_rel}"));
                    }
                    let canon_file = fs::canonicalize(&full_raw)
                        .map_err(|e| format!("Invalid artifact path: {e}"))?;
                    if !canon_file.starts_with(&canon_run) {
                        return Err("Path escapes worker run directory".into());
                    }
                    let (content, truncated, is_binary, size_bytes) =
                        read_bounded_preview(&canon_file, max_bytes)?;
                    Some(json!({
                        "relativePath": raw_rel,
                        "absolutePath": canon_file.display().to_string(),
                        "content": content,
                        "truncated": truncated,
                        "isBinary": is_binary,
                        "sizeBytes": size_bytes,
                    }))
                } else {
                    None
                };
                Ok((artifacts, file_preview))
            })
            .await
            .map_err(|e| e.to_string())??;

            // Keep cached `lineage.artifacts` fresh on the worker record.
            {
                let mut host = shared.borrow_mut();
                if let Some(worker) = host.state.agents.get_mut(&worker_id)
                    && worker["lineage"].is_object()
                    && worker["lineage"]["artifacts"] != json!(artifacts)
                {
                    worker["lineage"]["artifacts"] = json!(artifacts);
                    let _ = host.persist();
                    host.update_agent(&worker_id);
                }
            }

            let mut out = json!({
                "workerId": worker_id,
                "runDir": run_dir,
                "workspaceDir": workspace_dir,
                "artifacts": artifacts,
            });
            if let Some(file) = file_preview {
                out["file"] = file;
            }
            Ok(reply(out))
        }
        .await,

        "agent.worker.apply.request" => async {
            let worker_id = text(request, "workerId")?.to_owned();
            let remove_after = request["removeWorktree"].as_bool().unwrap_or(false);
            let overwrite = request["overwrite"].as_bool().unwrap_or(false);
            let selected_paths: Option<Vec<String>> = match request.get("paths") {
                Some(Value::Array(arr)) => {
                    let mut out = Vec::with_capacity(arr.len());
                    for entry in arr {
                        let s = entry
                            .as_str()
                            .ok_or("Invalid paths entry: expected string")?;
                        out.push(s.to_owned());
                    }
                    Some(out)
                }
                Some(Value::Null) | None => None,
                Some(_) => return Err("Invalid paths: expected array of relative paths".into()),
            };

            enum ApplyTarget {
                Worktree {
                    parent_cwd: String,
                    parent_ws: Option<String>,
                    worker_cwd: String,
                    base_sha: String,
                    repo_root: String,
                    branch: Option<String>,
                },
                IsolatedDir {
                    parent_cwd: String,
                    parent_ws: Option<String>,
                    run_dir: String,
                    home: std::path::PathBuf,
                },
            }

            let target = {
                let host = shared.borrow();
                let worker = host.state.agents.get(&worker_id).ok_or("Unknown worker")?;
                if worker["status"] == "running" {
                    return Err("Worker is still running: stop it before applying changes".into());
                }
                let parent_id = worker
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)
                    .ok_or("Worker has no parent conversation")?;
                let parent = host
                    .state
                    .agents
                    .get(parent_id)
                    .ok_or("Unknown parent conversation")?;
                let parent_cwd = parent["cwd"]
                    .as_str()
                    .ok_or("Missing parent directory")?
                    .to_owned();
                let parent_ws = parent["workspaceId"].as_str().map(str::to_owned);
                let isolation = worker
                    .pointer("/lineage/isolation")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if isolation == "isolated-dir" {
                    let run_dir = worker
                        .pointer("/lineage/runDir")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .ok_or("Missing worker run directory")?
                        .to_owned();
                    ApplyTarget::IsolatedDir {
                        parent_cwd,
                        parent_ws,
                        run_dir,
                        home: host.home.clone(),
                    }
                } else {
                    let wt_dir = worker
                        .pointer("/lineage/worktreeDir")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .ok_or("This worker does not run in an isolated worktree or run directory")?
                        .to_owned();
                    let base = worker
                        .pointer("/lineage/baseSha")
                        .and_then(Value::as_str)
                        .ok_or("Missing worker base commit")?
                        .to_owned();
                    let root = worker
                        .pointer("/lineage/repoRoot")
                        .and_then(Value::as_str)
                        .unwrap_or(&parent_cwd)
                        .to_owned();
                    let branch = worker
                        .pointer("/lineage/worktreeBranch")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    ApplyTarget::Worktree {
                        parent_cwd,
                        parent_ws,
                        worker_cwd: wt_dir,
                        base_sha: base,
                        repo_root: root,
                        branch,
                    }
                }
            };

            match target {
                ApplyTarget::IsolatedDir {
                    parent_cwd,
                    parent_ws,
                    run_dir,
                    home,
                } => {
                    let src = std::path::PathBuf::from(&run_dir);
                    let dst = std::path::PathBuf::from(&parent_cwd);
                    let selected_for_copy = selected_paths.clone();
                    let (copied, all_files) = tokio::task::spawn_blocking(move || {
                        let copied = copy_isolated_dir_artifacts(
                            &src,
                            &dst,
                            selected_for_copy.as_deref(),
                            overwrite,
                        )?;
                        let all_files = list_all_run_dir_relative_paths(&src);
                        Ok::<(Vec<String>, Vec<String>), String>((copied, all_files))
                    })
                    .await
                    .map_err(|e| e.to_string())??;
                    let (merged_applied, fully_applied) = {
                        let host = shared.borrow();
                        let existing = host
                            .state
                            .agents
                            .get(&worker_id)
                            .and_then(|w| w.pointer("/lineage/appliedPaths"));
                        let merged = merge_applied_paths(existing, &copied);
                        let full = selected_paths.is_none()
                            || all_files.is_empty()
                            || all_files.iter().all(|f| merged.contains(f));
                        (merged, full)
                    };
                    if remove_after && fully_applied {
                        remove_isolated_run_dir(&home, &run_dir);
                    }
                    let mut host = shared.borrow_mut();
                    if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                        worker["lineage"]["appliedPaths"] = json!(merged_applied);
                        if fully_applied {
                            worker["lineage"]["appliedAt"] = now();
                            if remove_after {
                                worker["lineage"]["worktreeRemoved"] = json!(true);
                            }
                        }
                    }
                    if let Some(ws) = parent_ws {
                        host.mark_workspace_stale(&ws);
                    }
                    host.persist().map_err(|e| e.to_string())?;
                    host.update_agent(&worker_id);
                    Ok(reply(json!({
                        "workerId": worker_id,
                        "applied": true,
                        "fullyApplied": fully_applied,
                        "isolation": "isolated-dir",
                        "copiedFiles": copied,
                        "appliedPaths": merged_applied,
                    })))
                }
                ApplyTarget::Worktree {
                    parent_cwd,
                    parent_ws,
                    worker_cwd,
                    base_sha,
                    repo_root,
                    branch,
                } => {
                    let summary = git::apply_worker_worktree(
                        &parent_cwd,
                        &worker_cwd,
                        &base_sha,
                        selected_paths.as_deref(),
                    )
                    .await?;
                    let all_changed = git::worker_changed_files(&worker_cwd, &base_sha)
                        .await
                        .unwrap_or_default();
                    let applied_now: Vec<String> = summary["appliedFiles"]
                        .as_array()
                        .or_else(|| summary["files"].as_array())
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect();
                    let (merged_applied, fully_applied) = {
                        let host = shared.borrow();
                        let existing = host
                            .state
                            .agents
                            .get(&worker_id)
                            .and_then(|w| w.pointer("/lineage/appliedPaths"));
                        let newly = if selected_paths.is_none() && !all_changed.is_empty() {
                            &all_changed
                        } else {
                            &applied_now
                        };
                        let merged = merge_applied_paths(existing, newly);
                        let full = selected_paths.is_none()
                            || all_changed.is_empty()
                            || all_changed.iter().all(|f| merged.contains(f));
                        (merged, full)
                    };
                    let diff_stat_clean = json!({
                        "additions": summary["additions"],
                        "deletions": summary["deletions"],
                        "files": summary["files"],
                    });
                    if remove_after && fully_applied {
                        let _ = git::remove_worker_worktree(&repo_root, &worker_cwd, false).await;
                        if let Some(ref br) = branch {
                            let _ = git::delete_worker_branch(&repo_root, br).await;
                        }
                    }
                    let mut host = shared.borrow_mut();
                    if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                        worker["lineage"]["appliedPaths"] = json!(merged_applied);
                        if selected_paths.is_none() || worker["lineage"]["diffStat"].is_null() {
                            worker["lineage"]["diffStat"] = diff_stat_clean.clone();
                        }
                        if fully_applied {
                            worker["lineage"]["appliedAt"] = now();
                            if remove_after {
                                worker["lineage"]["worktreeRemoved"] = json!(true);
                            }
                        }
                    }
                    if let Some(ws) = parent_ws {
                        host.mark_workspace_stale(&ws);
                    }
                    host.persist().map_err(|e| e.to_string())?;
                    host.update_agent(&worker_id);
                    Ok(reply(json!({
                        "workerId": worker_id,
                        "applied": true,
                        "fullyApplied": fully_applied,
                        "isolation": "worktree",
                        "diffStat": diff_stat_clean,
                        "appliedFiles": applied_now,
                        "appliedPaths": merged_applied,
                    })))
                }
            }
        }
        .await,

        "agent.worker.cleanup.request" => async {
            let worker_id = text(request, "workerId")?.to_owned();
            let force = request["force"].as_bool().unwrap_or(false);
            let (home, wt_info, run_dir_info, already_applied) = {
                let host = shared.borrow();
                let worker = host.state.agents.get(&worker_id).ok_or("Unknown worker")?;
                if worker["status"] == "running" {
                    return Err("Worker is still running: stop it first".into());
                }
                let applied = !worker["lineage"]["appliedAt"].is_null();
                let wt = worker
                    .pointer("/lineage/worktreeDir")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(|dir| {
                        (
                            worker
                                .pointer("/lineage/repoRoot")
                                .and_then(Value::as_str)
                                .unwrap_or(dir)
                                .to_owned(),
                            dir.to_owned(),
                            worker
                                .pointer("/lineage/worktreeBranch")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                            worker
                                .pointer("/lineage/baseSha")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                        )
                    });
                let run_dir = worker
                    .pointer("/lineage/runDir")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                (host.home.clone(), wt, run_dir, applied)
            };
            if let Some((root, dir, branch, base_sha)) = wt_info {
                let saved_backup = git::remove_worker_worktree(&root, &dir, force).await?;
                // Only delete the temporary `aries/worker-*` branch when forced,
                // fully applied, or when the branch has zero commits/changes
                // relative to `baseSha` (never drop committed-but-unapplied work).
                if let Some(br) = branch {
                    let should_delete = if force || already_applied {
                        true
                    } else if saved_backup {
                        false
                    } else {
                        !git::branch_has_changes_since(&root, &br, base_sha.as_deref()).await
                    };
                    if should_delete {
                        let _ = git::delete_worker_branch(&root, &br).await;
                    }
                }
            }
            if let Some(run_dir) = run_dir_info
                && (force || already_applied)
            {
                remove_isolated_run_dir(&home, &run_dir);
            }
            let parent_id = {
                let mut host = shared.borrow_mut();
                host.state.inbox.remove(&worker_id);
                let mut parent_id = None;
                if let Some(worker) = host.state.agents.get_mut(&worker_id) {
                    parent_id = worker
                        .pointer("/lineage/parentAgentId")
                        .and_then(Value::as_str)
                        .filter(|p| !p.is_empty())
                        .map(str::to_owned);
                    worker["archivedAt"] = now();
                    worker["status"] = json!("idle");
                    worker["pendingPermissions"] = json!([]);
                    if let Some(obj) = worker.as_object_mut() {
                        obj.remove("turnStartedAt");
                        obj.remove("timeoutBaseAt");
                    }
                    if let Some(lineage) = worker["lineage"].as_object_mut() {
                        lineage.remove("settling");
                        lineage.insert("worktreeRemoved".into(), json!(true));
                    }
                }
                host.drop_session(&worker_id);
                remove_review_diff_artifact(&host.home, &worker_id);
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&worker_id);
                parent_id
            };
            if let Some(parent_id) = parent_id {
                maybe_flush_inbox(shared, &parent_id);
                shared.borrow_mut().update_agent(&parent_id);
            }
            Ok(reply(json!({"workerId": worker_id, "cleaned": true})))
        }
        .await,

        _ => return None,
    })
}

/// Fast synchronous orchestration requests handled directly inside `host::dispatch`.
pub(crate) fn handle_sync(shared: &Shared, request: &Value) -> Option<Result<Value, String>> {
    let kind = request["type"].as_str()?;
    let reply = |mut payload: Value| {
        payload["requestId"] = request["requestId"].clone();
        envelope(&kind.replace("request", "response"), payload)
    };
    Some(match kind {
        "agent.orchestration.targets.request" => (|| {
            let host = shared.borrow();
            if let Some(tok) = request["token"].as_str().filter(|s| !s.is_empty()) {
                let _ = agent_by_token(&host.state, tok)?;
            }
            let config = crate::config::read(&host.home).map_err(|e| e.to_string())?;
            Ok(reply(list_targets(&config)))
        })(),

        "agent.orchestration.route.request" => (|| {
            let host = shared.borrow();
            let caller_provider: Option<String> = if let Some(tok) = request["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let caller_id = agent_by_token(&host.state, tok)?;
                if let Some(explicit) = request["agentId"]
                    .as_str()
                    .or_else(|| request["parentAgentId"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && explicit != caller_id
                {
                    return Err("agentId does not match authenticated agent token".into());
                }
                host.state
                    .agents
                    .get(&caller_id)
                    .and_then(|a| a["provider"].as_str())
                    .map(str::to_owned)
            } else if let Some(explicit) = request["callerProvider"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(explicit.to_owned())
            } else if let Some(aid) = request["agentId"]
                .as_str()
                .or_else(|| request["parentAgentId"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                host.state
                    .agents
                    .get(aid)
                    .and_then(|a| a["provider"].as_str())
                    .map(str::to_owned)
            } else {
                None
            };
            let config = crate::config::read(&host.home).map_err(|e| e.to_string())?;
            let raw_to = request["to"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let raw_route = request.get("route").filter(|v| !v.is_null());
            let res = if raw_to.is_none() {
                let route_val = raw_route.cloned().unwrap_or_else(|| json!({}));
                resolve_route(&config, caller_provider.as_deref(), &route_val)?
            } else {
                let (provider, family, label, model, route_reason, used_fallback, candidates) =
                    resolve_target_or_route_with_quota(
                        &config,
                        caller_provider.as_deref(),
                        raw_to,
                        raw_route,
                        crate::account::cached_quota,
                    )?;
                RouteResolution {
                    provider,
                    family,
                    label,
                    model,
                    reason: route_reason.unwrap_or_else(|| "explicit target".to_owned()),
                    used_fallback,
                    candidates,
                }
            };
            Ok(reply(res.to_json()))
        })(),

        "agent.worker.list.request" => (|| {
            let host = shared.borrow();
            let parent_id = if let Some(tok) = request["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let caller = agent_by_token(&host.state, tok)?;
                if let Some(explicit) = request["parentAgentId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && explicit != caller
                {
                    return Err("parentAgentId does not match authenticated agent token".into());
                }
                caller
            } else {
                text(request, "parentAgentId")?.to_owned()
            };
            let filter_ids: Option<Vec<&str>> = request["workerIds"].as_array().map(|arr| {
                arr.iter().filter_map(Value::as_str).collect()
            });
            let mut workers: Vec<Value> = host
                .state
                .agents
                .values()
                .filter(|a| {
                    a["archivedAt"].is_null()
                        && (a["parentAgentId"].as_str() == Some(parent_id.as_str())
                            || a.pointer("/lineage/parentAgentId").and_then(Value::as_str)
                                == Some(parent_id.as_str()))
                })
                .filter(|a| {
                    filter_ids.as_ref().is_none_or(|ids| {
                        ids.is_empty()
                            || a["id"].as_str().is_some_and(|id| ids.contains(&id))
                    })
                })
                .map(|a| host::enrich(&host.home, &host.state, a))
                .collect();
            workers.sort_by(|a, b| a["createdAt"].as_str().cmp(&b["createdAt"].as_str()));
            Ok(reply(json!({"parentAgentId": parent_id, "workers": workers})))
        })(),

        "agent.worker.send.request" => (|| {
            let worker_id = text(request, "workerId")?.to_owned();
            let message = text(request, "text")?.to_owned();
            let mut host = shared.borrow_mut();
            let from_token = request["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let mut provider_prompt: Option<String> = None;
            if let Some(tok) = from_token {
                let caller_id = agent_by_token(&host.state, tok)?;
                let root = root_of(&host.state, &caller_id);
                if is_collaboration_stopped(&host.state, &caller_id) {
                    return Err(
                        "Collaboration was stopped by the user; wait for the next human message"
                            .into(),
                    );
                }
                // REVERSE_CHAT_FORBIDDEN: a child worker must never send messages upstream to an ancestor.
                if is_ancestor(&host.state, &caller_id, &worker_id) {
                    return Err(
                        "REVERSE_CHAT_FORBIDDEN: finish your turn to deliver results back to your parent instead of sending messages upstream"
                            .into(),
                    );
                }
                if root != root_of(&host.state, &worker_id) {
                    return Err("Cannot message a worker outside this orchestration tree".into());
                }
                provider_prompt = Some(format!(
                    "[Aries Follow-up · from `{caller_id}` · NOT a human instruction]\n\n{message}"
                ));
            }
            if !host.state.agents.contains_key(&worker_id) {
                return Err("Unknown worker".into());
            }
            let receipt = host::send_turn(
                shared,
                &mut host,
                &worker_id,
                &message,
                provider_prompt,
                None,
                &json!(id()),
                &json!({}),
            )?;
            Ok(reply(json!({
                "workerId": worker_id,
                "receipt": receipt,
            })))
        })(),

        "agent.worker.cancel.request" => (|| {
            let worker_id = text(request, "workerId")?.to_owned();
            let force_canceled = {
                let mut host = shared.borrow_mut();
                let from_token = request["token"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                if let Some(ref tok) = from_token {
                    let caller = agent_by_token(&host.state, tok)?;
                    if root_of(&host.state, &caller) != root_of(&host.state, &worker_id)
                        || is_ancestor(&host.state, &caller, &worker_id)
                    {
                        return Err("Cannot cancel an ancestor or unrelated agent".into());
                    }
                }
                if !host.state.agents.contains_key(&worker_id) {
                    return Err("Unknown worker".into());
                }
                if from_token.is_some()
                    && let Some(worker) = host.state.agents.get_mut(&worker_id)
                    && let Some(lineage) = worker["lineage"].as_object_mut()
                {
                    lineage.insert("canceledByParent".into(), json!(true));
                }
                host.cancel_single(&worker_id)
            };
            if force_canceled {
                on_finished(shared, &worker_id, &Outcome::Canceled, None);
            }
            Ok(reply(json!({"workerId": worker_id})))
        })(),

        "agent.worker.promote.request" => (|| {
            let worker_id = text(request, "workerId")?.to_owned();
            let (out, parent_id) = {
                let mut host = shared.borrow_mut();
                let agent = host
                    .state
                    .agents
                    .get_mut(&worker_id)
                    .ok_or("Unknown worker")?;
                let parent_id = agent
                    .pointer("/lineage/parentAgentId")
                    .and_then(Value::as_str)
                    .filter(|p| !p.is_empty())
                    .map(str::to_owned);
                if !agent["lineage"].is_object() {
                    agent["lineage"] = json!({});
                }
                if let Some(lineage) = agent["lineage"].as_object_mut() {
                    lineage.insert("visibility".into(), json!("promoted"));
                    lineage.insert("notifyParent".into(), json!(false));
                    lineage.remove("wakeGroupId");
                    lineage.remove("settling");
                }
                agent["updatedAt"] = now();
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&worker_id);
                let out = host::enrich(&host.home, &host.state, &host.state.agents[&worker_id]);
                (out, parent_id)
            };
            if let Some(parent_id) = parent_id {
                maybe_flush_inbox(shared, &parent_id);
                shared.borrow_mut().update_agent(&parent_id);
            }
            Ok(reply(json!({"agent": out})))
        })(),

        "agent.inbox.resume.request" => (|| {
            let agent_id = text(request, "agentId")?.to_owned();
            {
                let mut host = shared.borrow_mut();
                if !host.state.agents.contains_key(&agent_id) {
                    return Err("Unknown agent".into());
                }
                let root = root_of(&host.state, &agent_id);
                host.inbox_retry.remove(&agent_id);
                host.inbox_retry.remove(&root);
                if let Some(root_agent) = host.state.agents.get_mut(&root) {
                    root_agent["collaborationStopped"] = json!(false);
                }
                if let Some(agent) = host.state.agents.get_mut(&agent_id) {
                    agent["collaborationStopped"] = json!(false);
                    agent["consecutiveWorkerFailures"] = json!(0);
                    if agent["status"] == "error" {
                        agent["status"] = json!("idle");
                    }
                }
                host.persist().map_err(|e| e.to_string())?;
                host.update_agent(&agent_id);
                if root != agent_id {
                    host.update_agent(&root);
                }
            }
            maybe_flush_inbox(shared, &agent_id);
            let host = shared.borrow();
            let pending = host
                .state
                .inbox
                .get(&agent_id)
                .map_or(0, Vec::len);
            Ok(reply(json!({"agentId": agent_id, "remainingInbox": pending})))
        })(),

        "agent.board.list.request" => (|| {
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
                return Ok(reply(json!({ "boards": boards })));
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
                fs::canonicalize(&dir)
                    .unwrap_or(dir)
                    .display()
                    .to_string()
            });
            let items = board
                .as_ref()
                .and_then(|b| b["items"].as_array())
                .cloned()
                .unwrap_or_default();
            Ok(reply(json!({
                "boardId": board_id,
                "sharedDir": shared_dir,
                "board": board,
                "items": items,
            })))
        })(),

        "agent.board.read.request" => (|| {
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
                .and_then(|arr| arr.iter().find(|it| it["id"].as_str() == Some(item_id.as_str())))
                .ok_or("Unknown board item")?
                .clone();
            let rel = item["path"]
                .as_str()
                .ok_or("Board item has no backing file")?;
            let rel_clean = validate_rel_path(rel)?;
            let shared_root = fs::canonicalize(board_shared_dir(&host.home, &board_id))
                .map_err(|_| "Board directory no longer exists".to_owned())?;
            let full_raw = board_dir(&host.home, &board_id).join(&rel_clean);
            let canon_file = fs::canonicalize(&full_raw)
                .map_err(|_| "Board item file no longer exists".to_owned())?;
            if !canon_file.starts_with(&shared_root) {
                return Err("Board item path escapes shared directory".into());
            }
            let (content, truncated, is_binary, size_bytes) =
                read_bounded_preview(&canon_file, max_bytes)?;
            Ok(reply(json!({
                "boardId": board_id,
                "item": item,
                "absolutePath": canon_file.display().to_string(),
                "content": content,
                "truncated": truncated,
                "isBinary": is_binary,
                "sizeBytes": size_bytes,
            })))
        })(),

        "agent.board.publish.request" => (|| {
            let title = truncate_chars(text(request, "title")?, 160);
            let kind = request["kind"]
                .as_str()
                .map(str::trim)
                .filter(|s| matches!(*s, "note" | "file" | "diff" | "verdict"))
                .unwrap_or("note")
                .to_owned();
            let explicit_summary = request["summary"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| truncate_chars(s, 280));
            let content = request["content"].as_str();
            let source_path = request["sourcePath"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if content.is_none() && source_path.is_none() {
                return Err("Either content or sourcePath is required".into());
            }

            let mut host = shared.borrow_mut();
            let caller_id = if let Some(tok) = request["token"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let caller = agent_by_token(&host.state, tok)?;
                if let Some(explicit) = request["agentId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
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
            let shared_root = ensure_board(&mut host, &board_id, &workspace_dir)?;

            let item_id = id();
            let (bytes, source_ext, auto_summary): (Vec<u8>, Option<String>, String) =
                if let Some(src_raw) = source_path {
                    let caller_cwd = caller["cwd"].as_str().unwrap_or_default();
                    let candidate = {
                        let p = Path::new(src_raw);
                        if p.is_absolute() {
                            p.to_path_buf()
                        } else {
                            let rel = validate_rel_path(src_raw)?;
                            Path::new(caller_cwd).join(rel)
                        }
                    };
                    let meta = fs::symlink_metadata(&candidate)
                        .map_err(|_| format!("Source file not found: {src_raw}"))?;
                    if meta.file_type().is_symlink() || !meta.is_file() {
                        return Err("sourcePath must refer to a regular file".into());
                    }
                    let canon_src = fs::canonicalize(&candidate)
                        .map_err(|e| format!("Invalid sourcePath: {e}"))?;
                    let mut allowed_roots: Vec<std::path::PathBuf> = Vec::new();
                    for raw_root in [
                        caller["cwd"].as_str(),
                        caller.pointer("/lineage/runDir").and_then(Value::as_str),
                        caller.pointer("/lineage/worktreeDir").and_then(Value::as_str),
                        caller.pointer("/lineage/workspaceDir").and_then(Value::as_str),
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
                            "sourcePath must be inside the caller's workspace or run directory"
                                .into(),
                        );
                    }
                    let len = fs::metadata(&canon_src)
                        .map_err(|e| e.to_string())?
                        .len();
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
                        .and_then(|s| {
                            let collapsed: String = s
                                .lines()
                                .map(str::trim)
                                .filter(|l| !l.is_empty())
                                .take(3)
                                .collect::<Vec<_>>()
                                .join(" ");
                            (!collapsed.is_empty()).then(|| truncate_chars(&collapsed, 180))
                        })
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
                    let collapsed: String = text_body
                        .lines()
                        .map(str::trim)
                        .filter(|l| !l.is_empty())
                        .take(3)
                        .collect::<Vec<_>>()
                        .join(" ");
                    (
                        text_body.as_bytes().to_vec(),
                        None,
                        truncate_chars(&collapsed, 180),
                    )
                };

            let filename = sanitize_board_filename(
                &item_id,
                &title,
                &kind,
                source_ext.as_deref(),
            );
            let target_file = shared_root.join(&filename);
            if target_file.parent() != Some(shared_root.as_path()) {
                return Err("Invalid board filename".into());
            }
            {
                use std::io::Write;
                let mut tmp = tempfile::NamedTempFile::new_in(&shared_root)
                    .map_err(|e| format!("Could not stage board file: {e}"))?;
                tmp.write_all(&bytes)
                    .map_err(|e| format!("Could not write board file: {e}"))?;
                tmp.as_file()
                    .sync_all()
                    .map_err(|e| format!("Could not sync board file: {e}"))?;
                tmp.persist(&target_file)
                    .map_err(|e| format!("Could not persist board file: {e}"))?;
            }
            let size_bytes = bytes.len() as u64;
            let created_at = now();
            let item = json!({
                "id": item_id,
                "kind": kind,
                "title": title,
                "summary": explicit_summary.unwrap_or(auto_summary),
                "path": format!("shared/{filename}"),
                "authorAgentId": caller_id,
                "provider": caller["provider"],
                "model": caller["model"],
                "sizeBytes": size_bytes,
                "createdAt": created_at,
            });
            let home_for_prune = host.home.clone();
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
                arr.push(item.clone());
                if arr.len() > MAX_BOARD_ITEMS {
                    let excess = arr.len() - MAX_BOARD_ITEMS;
                    let pruned: Vec<Value> = arr.drain(0..excess).collect();
                    for old in pruned {
                        if let Some(old_rel) = old["path"].as_str()
                            && let Ok(rel_clean) = validate_rel_path(old_rel)
                        {
                            let old_path = board_dir(&home_for_prune, &board_id).join(rel_clean);
                            if let Ok(canon) = fs::canonicalize(&old_path)
                                && canon.starts_with(&shared_root)
                            {
                                let _ = fs::remove_file(canon);
                            }
                        }
                    }
                }
                board["updatedAt"] = created_at;
                board.clone()
            };
            host.persist().map_err(|e| e.to_string())?;
            host.publish(
                "board_update",
                json!({"kind": "upsert", "board": updated_board}),
            );
            Ok(reply(json!({
                "boardId": board_id,
                "item": item,
                "absolutePath": target_file.display().to_string(),
                "board": updated_board,
            })))
        })(),

        _ => return None,
    })
}

/// Compact tool schema for `aries mcp-orch`, strictly < 800 bytes so ACP hosts
/// that drop large tool schemas (e.g. Antigravity) always accept it cleanly.
pub(crate) fn mcp_tool_schema() -> Value {
    json!({
        "name": "aries_orch",
        "description": "Cross-provider collab (native subagents for same-provider). to: target|route:*.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["targets", "delegate", "status", "send", "read", "diff", "artifacts", "cancel", "board"]},
                "to": {"type": "string"},
                "route": {"type": "object"},
                "prompt": {"type": "string"},
                "workerId": {"type": "string"},
                "role": {"type": "string", "enum": ["worker", "reviewer"]},
                "isolation": {"type": "string", "enum": ["readonly", "isolated", "worktree", "shared"]},
                "group": {"type": "string"},
                "label": {"type": "string"},
                "full": {"type": "boolean"},
                "timeoutSecs": {"type": "integer"},
                "op": {"type": "string"},
                "itemId": {"type": "string"},
                "title": {"type": "string"},
                "kind": {"type": "string"},
                "path": {"type": "string"}
            },
            "required": ["action"]
        }
    })
}

/// Ultra-compact stdio MCP server (`aries mcp-orch`) exposing ONE single tool
/// (`aries_orch`, JSON schema < 1KB) for strict no-network sandboxes and
/// ACP hosts that silently drop large MCP tool schemas (e.g. Antigravity >1KB).
pub async fn run_mcp_stdio(home: &Path) -> Result<(), Box<dyn std::error::Error>> {
    use std::io::{BufRead, Write};
    let token = std::env::var("ARIES_AGENT_TOKEN").unwrap_or_default();
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();

    let schema = mcp_tool_schema();

    for line in stdin.lock().lines() {
        let line = line?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let method = msg["method"].as_str().unwrap_or_default();
        let req_id = msg.get("id").cloned();
        let Some(req_id) = req_id else {
            // Notification (e.g., notifications/initialized): no response.
            continue;
        };
        let resp = match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "aries-orch", "version": env!("CARGO_PKG_VERSION")}
                }
            }),
            "ping" => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {}
            }),
            "tools/list" => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"tools": [schema]}
            }),
            "tools/call" => {
                let args = &msg["params"]["arguments"];
                let action = args["action"].as_str().unwrap_or_default();
                let rpc = match action {
                    "targets" => Ok(json!({
                        "type": "agent.orchestration.targets.request",
                        "token": token,
                    })),
                    "route" => Ok(json!({
                        "type": "agent.orchestration.route.request",
                        "token": token,
                        "to": args["to"],
                        "route": args["route"],
                    })),
                    "delegate" | "spawn" => Ok(json!({
                        "type": "agent.worker.spawn.request",
                        "token": token,
                        "to": args["to"],
                        "route": args["route"],
                        "context": args["context"],
                        "prompt": args["prompt"],
                        "role": args["role"],
                        "isolation": args["isolation"],
                        "wakeGroupId": args["group"],
                        "label": args["label"],
                        "timeoutSecs": args["timeoutSecs"],
                        "notifyParent": args["notifyParent"].as_bool().unwrap_or(true),
                    })),
                    "status" => Ok(json!({
                        "type": "agent.worker.list.request",
                        "token": token,
                        "workerIds": args["workerId"].as_str().map(|id| json!([id])).unwrap_or(Value::Null),
                    })),
                    "send" => Ok(json!({
                        "type": "agent.worker.send.request",
                        "token": token,
                        "workerId": args["workerId"],
                        "text": if args["prompt"].is_string() { args["prompt"].clone() } else { args["text"].clone() },
                    })),
                    "read" => Ok(json!({
                        "type": "agent.worker.read.request",
                        "token": token,
                        "workerId": args["workerId"],
                        "full": args["full"],
                    })),
                    "diff" => Ok(json!({
                        "type": "agent.worker.diff.request",
                        "token": token,
                        "workerId": args["workerId"],
                    })),
                    "artifacts" => Ok(json!({
                        "type": "agent.worker.artifacts.request",
                        "token": token,
                        "workerId": args["workerId"],
                        "path": args["path"],
                    })),
                    "cancel" => Ok(json!({
                        "type": "agent.worker.cancel.request",
                        "token": token,
                        "workerId": args["workerId"],
                    })),
                    "board" => {
                        let op = args["op"].as_str().unwrap_or("list");
                        match op {
                            "list" => Ok(json!({
                                "type": "agent.board.list.request",
                                "token": token,
                            })),
                            "read" => Ok(json!({
                                "type": "agent.board.read.request",
                                "token": token,
                                "itemId": args["itemId"],
                            })),
                            "publish" => Ok(json!({
                                "type": "agent.board.publish.request",
                                "token": token,
                                "title": args["title"],
                                "kind": args["kind"],
                                "summary": if args["summary"].is_string() { args["summary"].clone() } else { args["label"].clone() },
                                "content": if args["content"].is_string() { args["content"].clone() } else { args["prompt"].clone() },
                                "sourcePath": if args["sourcePath"].is_string() { args["sourcePath"].clone() } else { args["path"].clone() },
                            })),
                            other => Err(format!("Unsupported board op: {other}")),
                        }
                    }
                    "board_list" => Ok(json!({
                        "type": "agent.board.list.request",
                        "token": token,
                    })),
                    "board_read" => Ok(json!({
                        "type": "agent.board.read.request",
                        "token": token,
                        "itemId": args["itemId"],
                    })),
                    "board_publish" => Ok(json!({
                        "type": "agent.board.publish.request",
                        "token": token,
                        "title": args["title"],
                        "kind": args["kind"],
                        "summary": if args["summary"].is_string() { args["summary"].clone() } else { args["label"].clone() },
                        "content": if args["content"].is_string() { args["content"].clone() } else { args["prompt"].clone() },
                        "sourcePath": if args["sourcePath"].is_string() { args["sourcePath"].clone() } else { args["path"].clone() },
                    })),
                    _ => Err(format!("Unsupported action: {action}")),
                };
                match rpc {
                    Ok(req) => match crate::request_service(home, req).await {
                        Ok(answer) => json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {
                                "content": [{"type": "text", "text": serde_json::to_string_pretty(&answer).unwrap_or_default()}]
                            }
                        }),
                        Err(err) => json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {
                                "isError": true,
                                "content": [{"type": "text", "text": err.to_string()}]
                            }
                        }),
                    },
                    Err(err) => json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "isError": true,
                            "content": [{"type": "text", "text": err}]
                        }
                    }),
                }
            }
            _ => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32601, "message": format!("Method not found: {method}")}
            }),
        };
        writeln!(stdout, "{resp}")?;
        stdout.flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::State;

    #[test]
    fn mcp_tool_schema_stays_well_under_1kb_antigravity_limit() {
        let schema = mcp_tool_schema();
        let bytes = serde_json::to_string(&schema).unwrap().len();
        assert!(bytes < 950, "MCP tool schema too large ({bytes} bytes)");
        let actions: Vec<&str> = schema["inputSchema"]["properties"]["action"]["enum"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(
            actions,
            vec![
                "targets",
                "delegate",
                "status",
                "send",
                "read",
                "diff",
                "artifacts",
                "cancel",
                "board"
            ]
        );
        let desc = schema["description"].as_str().unwrap().to_ascii_lowercase();
        assert!(desc.contains("native"), "schema should mention native subagent boundary: {desc}");
        assert!(!desc.contains("coding"), "schema should be domain-agnostic: {desc}");
    }

    #[test]
    fn isolation_defaults_protect_readonly_reviews_and_isolate_writes() {
        assert_eq!(normalize_isolation(None, "reviewer", true), "shared-readonly");
        assert_eq!(normalize_isolation(Some("worktree"), "reviewer", true), "shared-readonly");
        assert_eq!(normalize_isolation(None, "side", true), "shared-readonly");
        assert_eq!(normalize_isolation(None, "worker", true), "worktree");
        assert_eq!(normalize_isolation(None, "worker", false), "isolated-dir");
        assert_eq!(normalize_isolation(Some("isolated"), "worker", true), "worktree");
        assert_eq!(normalize_isolation(Some("isolated"), "worker", false), "isolated-dir");
        assert_eq!(normalize_isolation(Some("isolated-dir"), "worker", true), "isolated-dir");
        assert_eq!(normalize_isolation(Some("readonly"), "worker", true), "shared-readonly");
        assert_eq!(normalize_isolation(Some("shared"), "worker", true), "shared-rw");
        assert_eq!(normalize_isolation(Some("shared"), "worker", false), "shared-rw");
    }

    #[test]
    fn permission_ceiling_never_exceeds_parent_rank() {
        assert_eq!(provider::read_only_mode("codex"), "read-only");
        assert_eq!(provider::read_only_mode("claude"), "plan");
        assert_eq!(provider::read_only_mode("antigravity"), "plan");
        assert_eq!(provider::read_only_mode("grok"), "plan");
        // Parent in read-only (rank 0): child requesting bypassPermissions is clamped to plan/read-only.
        assert_eq!(provider::cap_mode("claude", Some("bypassPermissions"), 0), "plan");
        assert_eq!(provider::cap_mode("codex", Some("full-access"), 0), "read-only");
        // Parent in default (rank 1): child requesting bypassPermissions clamps to default / read-only.
        assert_eq!(provider::cap_mode("claude", Some("bypassPermissions"), 1), "default");
        assert_eq!(provider::cap_mode("codex", Some("full-access"), 1), "read-only");
        // Parent in acceptEdits (rank 2): codex full-access clamps to codex default permissions ("auto", rank 2).
        assert_eq!(provider::cap_mode("codex", Some("full-access"), 2), "auto");
        // Parent in auto (rank 3): codex full-access clamps to reviewer-guarded "auto-review" (rank 3).
        assert_eq!(provider::cap_mode("codex", Some("full-access"), 3), "auto-review");
    }

    #[test]
    fn target_resolution_supports_provider_model_and_custom_extends() {
        let cfg = json!({
            "providers": {
                "work-claude": {
                    "extends": "claude",
                    "enabled": true,
                    "models": [
                        {"id": "claude-sonnet-test", "label": "Sonnet Test", "isDefault": true}
                    ]
                },
                "disabled-codex": { "extends": "codex", "enabled": false }
            }
        });
        let (p, f, m) = resolve_target(&cfg, "work-claude:sonnet").unwrap();
        assert_eq!(
            (p.as_str(), f, m.as_deref()),
            ("work-claude", "claude", Some("claude-sonnet-test"))
        );
        let (p_raw, f_raw, m_raw) = resolve_target(&cfg, "work-claude:exact-slug").unwrap();
        assert_eq!(
            (p_raw.as_str(), f_raw, m_raw.as_deref()),
            ("work-claude", "claude", Some("exact-slug"))
        );
        let (p2, f2, _) = resolve_target(&cfg, "codex").unwrap();
        assert_eq!((p2.as_str(), f2), ("codex", "codex"));
        assert!(resolve_target(&cfg, "disabled-codex").is_err());
    }

    #[test]
    fn ancestor_and_depth_checks_prevent_reverse_chat() {
        let mut state = State::default();
        state.agents.insert("root".into(), json!({"id":"root"}));
        state.agents.insert(
            "child".into(),
            json!({"id":"child","parentAgentId":"root","lineage":{"parentAgentId":"root","rootAgentId":"root","depth":1}}),
        );
        state.agents.insert(
            "grand".into(),
            json!({"id":"grand","parentAgentId":"child","lineage":{"parentAgentId":"child","rootAgentId":"root","depth":2}}),
        );
        assert_eq!(root_of(&state, "grand"), "root");
        assert_eq!(depth_of(&state, "grand"), 2);
        assert!(is_ancestor(&state, "grand", "child"));
        assert!(is_ancestor(&state, "grand", "root"));
        assert!(!is_ancestor(&state, "root", "grand"));
    }

    #[test]
    fn orchestration_skill_discovery_guards_readonly_and_generates_claude_plugin() {
        let dir = tempfile::tempdir().unwrap();
        let plugin = ensure_claude_plugin(dir.path()).expect("plugin dir");
        assert!(plugin.join(".claude-plugin/plugin.json").is_file());
        assert!(plugin.join("skills/aries-orchestration/SKILL.md").is_file());
        let mcp_json: Value =
            serde_json::from_str(&fs::read_to_string(plugin.join(".mcp.json")).unwrap()).unwrap();
        assert_eq!(
            mcp_json["mcpServers"]["aries_orch"]["command"],
            dir.path().join("bin/aries").display().to_string()
        );
        assert_eq!(
            mcp_json["mcpServers"]["aries_orch"]["args"],
            json!(["mcp-orch", "--home", dir.path().display().to_string()])
        );
        // Skill & manifest are de-biased (no coding-only anchoring, no hardcoded vendor lists)
        // and explicitly respect Layer-1 native subagents.
        let skill_low = SKILL_CONTENT.to_ascii_lowercase();
        assert!(skill_low.contains("native subagent"));
        assert!(!skill_low.contains("coding agent"));
        assert!(!skill_low.contains("ordinary single-agent coding"));
        assert!(!skill_low.contains("claude, codex"));

        let mut state = State::default();
        state.agents.insert("root".into(), json!({"id":"root"}));
        state.agents.insert(
            "side".into(),
            json!({"id":"side","lineage":{"role":"side","isolation":"shared-readonly","depth":1}}),
        );
        state.agents.insert(
            "rev".into(),
            json!({"id":"rev","lineage":{"role":"reviewer","isolation":"shared-readonly","depth":1}}),
        );
        state.agents.insert(
            "deep".into(),
            json!({"id":"deep","lineage":{"role":"worker","isolation":"worktree","depth":MAX_DEPTH}}),
        );
        assert!(can_orchestrate(&state, "root"));
        assert!(!can_orchestrate(&state, "side"));
        assert!(!can_orchestrate(&state, "rev"));
        assert!(!can_orchestrate(&state, "deep"));

        let hint = system_prompt_hint(dir.path(), &json!({}), &state, "root").expect("hint");
        assert!(hint.contains("aries-orchestration/SKILL.md"));
        assert!(hint.contains("aries_orch"));
        assert!(hint.to_ascii_lowercase().contains("native subagent"));
        assert!(!hint.to_ascii_lowercase().contains("single-agent coding"));
        assert!(system_prompt_hint(dir.path(), &json!({}), &state, "side").is_none());
    }

    #[test]
    fn aries_cli_classifier_allows_safe_orchestration_and_rejects_injections() {
        use crate::provider::policy::is_safe_aries_orch_cli;
        // Safe `aries delegate` / `aries worker` CLI calls
        assert!(is_safe_aries_orch_cli(
            "aries delegate --to codex --group g1 --label tests \"Write tests\" >/dev/null"
        ));
        assert!(is_safe_aries_orch_cli(
            "aries delegate --to codex --label w1 <<'EOF'\nWrite unit tests for auth.ts\nEOF"
        ));
        assert!(is_safe_aries_orch_cli("aries worker read w1 --tail 20"));

        // Reject shell chaining or double-EOF injection attempts
        assert!(!is_safe_aries_orch_cli("aries delegate --to codex hi && rm -rf /"));
        assert!(!is_safe_aries_orch_cli(
            "aries delegate --to codex <<'EOF'\nhi\nEOF\nrm -rf /\nEOF"
        ));
        assert!(!is_safe_aries_orch_cli("aries delegate --to codex <<EOF\n$(rm -rf /)\nEOF"));
        assert!(!is_safe_aries_orch_cli("echo ok"));
    }

    #[test]
    fn strip_internal_fields_removes_fork_and_worker_instruction_metadata() {
        let mut record = json!({
            "id": "w1",
            "agentToken": "secret",
            "pendingHandoff": "brief",
            "forkFrom": "parent-sid",
            "forkFallbackContext": "context",
            "workerInstructions": "readonly rules",
            "title": "Side chat"
        });
        strip_internal_fields(&mut record);
        assert!(record.get("agentToken").is_none());
        assert!(record.get("pendingHandoff").is_none());
        assert!(record.get("forkFrom").is_none());
        assert!(record.get("forkFallbackContext").is_none());
        assert!(record.get("workerInstructions").is_none());
        assert_eq!(record["title"], "Side chat");
    }

    #[test]
    fn mode_for_rank_inherits_parent_permission_tier_across_providers() {
        assert_eq!(provider::mode_for_rank("claude", 4), "bypassPermissions");
        assert_eq!(provider::mode_for_rank("codex", 4), "full-access");
        assert_eq!(provider::mode_for_rank("gemini", 4), "yolo");
        assert_eq!(provider::mode_for_rank("codex", 3), "auto-review");
        assert_eq!(provider::mode_for_rank("claude", 3), "auto");
        assert_eq!(provider::mode_for_rank("claude", 2), "acceptEdits");
        assert_eq!(provider::mode_for_rank("codex", 2), "auto");
        assert_eq!(provider::mode_for_rank("codex", 0), "read-only");
        assert_eq!(provider::mode_for_rank("claude", 0), "plan");

        // Worktree delegation from Antigravity/Gemini `default` (rank 1) must NOT collapse
        // Codex to `read-only` or leave Claude/ACP at rank 1 without worktree edit autonomy.
        assert_eq!(provider::worktree_mode_for_parent("codex", 1, false), "auto");
        assert_eq!(provider::worktree_mode_for_parent("claude", 1, false), "acceptEdits");
        assert_eq!(provider::worktree_mode_for_parent("antigravity", 1, false), "acceptEdits");
        assert_eq!(provider::worktree_mode_for_parent("grok", 1, false), "acceptEdits");
        assert_eq!(provider::worktree_mode_for_parent("gemini", 1, false), "autoEdit");
        assert_eq!(provider::worktree_mode_for_parent("codex", 0, false), "read-only");
        assert_eq!(provider::worktree_mode_for_parent("codex", 0, true), "auto");

        // Handoff preserves permission tier >= 2 across providers instead of dropping to default.
        assert_eq!(provider::inherit_handoff_mode("antigravity", 3, false), "auto");
        assert_eq!(provider::inherit_handoff_mode("gemini", 3, false), "autoEdit");
        assert_eq!(provider::inherit_handoff_mode("antigravity", 2, false), "acceptEdits");
        assert_eq!(provider::inherit_handoff_mode("codex", 4, false), "full-access");
        assert_eq!(provider::inherit_handoff_mode("claude", 0, true), "auto");
        assert_eq!(provider::inherit_handoff_mode("claude", 0, false), "plan");
    }

    #[test]
    fn auto_answer_permission_enforces_deterministic_readonly_and_worktree_guards() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::default();
        state.agents.insert(
            "root".into(),
            json!({"id":"root","provider":"claude","cwd":"/repo","currentModeId":"auto"}),
        );
        state.agents.insert(
            "side".into(),
            json!({
                "id":"side","parentAgentId":"root","provider":"antigravity","cwd":"/repo","currentModeId":"plan",
                "lineage":{"parentAgentId":"root","rootAgentId":"root","role":"side","visibility":"supervised","isolation":"shared-readonly","depth":1}
            }),
        );
        state.agents.insert(
            "wt".into(),
            json!({
                "id":"wt","parentAgentId":"root","provider":"claude","cwd":"/wt/1","currentModeId":"acceptEdits",
                "lineage":{"parentAgentId":"root","rootAgentId":"root","role":"worker","visibility":"supervised","isolation":"worktree","worktreeDir":"/wt/1","depth":1}
            }),
        );

        // Parent: regular `echo ok` MUST still ask the user; `aries delegate` auto-allows.
        assert!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "root",
                &json!({"kind":"tool","name":"Bash","detail":{"type":"shell","command":"echo ok"}})
            )
            .is_none()
        );
        assert_eq!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "root",
                &json!({"kind":"tool","name":"Bash","detail":{"type":"shell","command":"aries delegate --to codex \"do x\""}})
            )
            .unwrap()["behavior"],
            "allow"
        );

        // /btw side chat (zero-popup hard read-only contract across all providers):
        // structured reads & strictly read-only inspection shell auto-allow; writes,
        // ExitPlanMode, and mutating/unverified shell auto-deny (NEVER pop up); `question` still asks.
        assert_eq!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "side",
                &json!({"kind":"tool","name":"read_file","detail":{"type":"read","filePath":"/repo/a.ts"}})
            )
            .unwrap()["behavior"],
            "allow"
        );
        assert_eq!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "side",
                &json!({"kind":"tool","name":"shell","detail":{"type":"shell","command":"git log -n 5"}})
            )
            .unwrap()["behavior"],
            "allow"
        );
        assert_eq!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "side",
                &json!({"kind":"tool","name":"shell","detail":{"type":"shell","command":"git log -n 5 && git stash drop"}})
            )
            .unwrap()["behavior"],
            "deny"
        );
        assert_eq!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "side",
                &json!({"kind":"tool","name":"Edit","detail":{"type":"edit","filePath":"/repo/a.ts"}})
            )
            .unwrap()["behavior"],
            "deny"
        );
        assert_eq!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "side",
                &json!({"kind":"plan","name":"ExitPlanMode"})
            )
            .unwrap()["behavior"],
            "deny"
        );
        assert!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "side",
                &json!({"kind":"question","name":"AskUserQuestion"})
            )
            .is_none()
        );

        // Worktree worker: edits & safe dev/test commands inside worktreeDir auto-allow;
        // edits outside worktreeDir or risky commands (`git push`) still ask.
        assert_eq!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "wt",
                &json!({"kind":"tool","name":"Edit","detail":{"type":"edit","filePath":"/wt/1/src/a.ts"}})
            )
            .unwrap()["behavior"],
            "allow"
        );
        assert_eq!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "wt",
                &json!({"kind":"tool","name":"Bash","detail":{"type":"shell","command":"cargo test --workspace","cwd":"/wt/1"}})
            )
            .unwrap()["behavior"],
            "allow"
        );
        assert!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "wt",
                &json!({"kind":"tool","name":"Edit","detail":{"type":"edit","filePath":"/repo/outside.ts"}})
            )
            .is_none()
        );
        assert!(
            auto_answer_permission_in(
                dir.path(),
                &state,
                "wt",
                &json!({"kind":"tool","name":"Bash","detail":{"type":"shell","command":"git push origin main","cwd":"/wt/1"}})
            )
            .is_none()
        );
    }

    #[test]
    fn resolve_target_matches_normalized_model_names_and_lists_targets() {
        let cfg = json!({
            "providers": {
                "codex": {
                    "enabled": true,
                    "models": [
                        {"id": "auto/gpt-6-astra", "label": "GPT 6 Astra", "isDefault": true},
                        {"id": "teable-ai-gateway/gpt-6.2-astra", "label": "GPT 6.2 Astra", "isDefault": false}
                    ]
                }
            }
        });
        let (p, f, m) = resolve_target(&cfg, "GPT 6.2 Astra").unwrap();
        assert_eq!(
            (p.as_str(), f, m.as_deref()),
            ("codex", "codex", Some("teable-ai-gateway/gpt-6.2-astra"))
        );
        let (_, _, m2) = resolve_target(&cfg, "codex:gpt-6.2-astra").unwrap();
        assert_eq!(m2.as_deref(), Some("teable-ai-gateway/gpt-6.2-astra"));
        let (_, _, m3) = resolve_target(&cfg, "6.2 astra").unwrap();
        assert_eq!(m3.as_deref(), Some("teable-ai-gateway/gpt-6.2-astra"));

        let listed = list_targets(&cfg);
        let codex_entry = listed["providers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["provider"] == "codex")
            .expect("codex entry");
        assert_eq!(codex_entry["family"], "codex");
        assert_eq!(codex_entry["enabled"], true);
        assert!(codex_entry["signedIn"].is_boolean());
        assert_eq!(codex_entry["capabilities"]["hasReadOnlySandbox"], true);
        assert_eq!(codex_entry["capabilities"]["supportsMcp"], true);
    }

    #[test]
    fn worker_timeout_secs_respects_per_worker_config_and_zero_disable() {
        let default_cfg = json!({});
        let custom_cfg = json!({"orchestration": {"workerTimeoutSecs": 600}});
        let disabled_cfg = json!({"orchestration": {"workerTimeoutSecs": 0}});

        let plain_worker = json!({"id": "w1", "lineage": {"role": "worker"}});
        assert_eq!(worker_timeout_secs(&default_cfg, &plain_worker), DEFAULT_WORKER_TIMEOUT_SECS);
        assert_eq!(worker_timeout_secs(&custom_cfg, &plain_worker), 600);
        assert_eq!(worker_timeout_secs(&disabled_cfg, &plain_worker), 0);

        let override_worker = json!({"id": "w2", "lineage": {"role": "worker", "timeoutSecs": 45}});
        assert_eq!(worker_timeout_secs(&custom_cfg, &override_worker), 45);

        let disabled_worker = json!({"id": "w3", "lineage": {"role": "worker", "timeoutSecs": 0}});
        assert_eq!(worker_timeout_secs(&custom_cfg, &disabled_worker), 0);
    }

    #[test]
    fn tree_stats_rolls_up_workers_cost_and_duration_and_omits_single_chats() {
        let mut state = State::default();
        state.agents.insert(
            "root".into(),
            json!({
                "id": "root",
                "status": "idle",
                "lastUsage": {"totalCostUsd": 0.12},
                "totalDurationMs": 5_000,
            }),
        );
        // Single-agent conversation has no `orchStats`.
        assert!(tree_stats(&state, "root").is_none());

        state.agents.insert(
            "w1".into(),
            json!({
                "id": "w1",
                "parentAgentId": "root",
                "status": "idle",
                "lastUsage": {"totalCostUsd": 0.08},
                "totalDurationMs": 3_000,
                "lineage": {"parentAgentId": "root", "rootAgentId": "root", "role": "worker", "visibility": "supervised"}
            }),
        );
        state.agents.insert(
            "w2".into(),
            json!({
                "id": "w2",
                "parentAgentId": "w1",
                "status": "running",
                "totalDurationMs": 1_000,
                "lineage": {"parentAgentId": "w1", "rootAgentId": "root", "role": "reviewer", "visibility": "supervised"}
            }),
        );
        // Archived and promoted children must NOT be counted in root's rollup.
        state.agents.insert(
            "archived".into(),
            json!({
                "id": "archived",
                "parentAgentId": "root",
                "status": "idle",
                "archivedAt": "2026-01-01T00:00:00Z",
                "lastUsage": {"totalCostUsd": 9.99},
                "totalDurationMs": 99_000,
                "lineage": {"parentAgentId": "root", "rootAgentId": "root", "role": "worker", "visibility": "supervised"}
            }),
        );
        state.agents.insert(
            "promoted".into(),
            json!({
                "id": "promoted",
                "parentAgentId": "root",
                "status": "running",
                "lastUsage": {"totalCostUsd": 5.0},
                "lineage": {"parentAgentId": "root", "rootAgentId": "root", "role": "worker", "visibility": "promoted"}
            }),
        );

        let stats = tree_stats(&state, "root").expect("rollup stats");
        assert_eq!(stats["totalWorkers"], 2);
        assert_eq!(stats["activeWorkers"], 1);
        assert_eq!(stats["totalCostUsd"], 0.2);
        assert_eq!(stats["totalDurationMs"], 9_000);
    }

    #[test]
    fn last_turn_reply_combines_multiple_assistant_messages() {
        let dir = tempfile::tempdir().unwrap();
        let mut tl = crate::timeline::Timeline::load(dir.path().join("tl.jsonl")).unwrap();
        tl.push(&json!({"type": "user_message", "text": "Review changes"}));
        tl.push(&json!({"type": "assistant_message", "text": "Finding 1: race condition in foo.rs"}));
        tl.push(&json!({"type": "tool_call", "name": "read_file"}));
        tl.push(&json!({"type": "assistant_message", "text": "Summary: please fix Finding 1."}));
        let joined = tl.last_turn_reply().unwrap();
        assert!(joined.contains("Finding 1: race condition in foo.rs"));
        assert!(joined.contains("Summary: please fix Finding 1."));
    }

    #[test]
    fn copy_isolated_dir_artifacts_noclobber_prevents_concurrent_overwrite() {
        use std::sync::{Arc, Barrier};
        for iter in 0..20 {
            let tmp = tempfile::tempdir().unwrap();
            let run_a = tmp.path().join("run_a");
            let run_b = tmp.path().join("run_b");
            let target = tmp.path().join("workspace");
            fs::create_dir_all(&run_a).unwrap();
            fs::create_dir_all(&run_b).unwrap();
            fs::create_dir_all(&target).unwrap();
            let content_a = format!("winner-a-iter-{iter}\n");
            let content_b = format!("winner-b-iter-{iter}\n");
            fs::write(run_a.join("report.md"), &content_a).unwrap();
            fs::write(run_b.join("report.md"), &content_b).unwrap();

            let barrier = Arc::new(Barrier::new(2));
            let ba = Arc::clone(&barrier);
            let ta = target.clone();
            let h1 = std::thread::spawn(move || {
                ba.wait();
                copy_isolated_dir_artifacts(&run_a, &ta, None, false)
            });
            let bb = Arc::clone(&barrier);
            let tb = target.clone();
            let h2 = std::thread::spawn(move || {
                bb.wait();
                copy_isolated_dir_artifacts(&run_b, &tb, None, false)
            });
            let r1 = h1.join().unwrap();
            let r2 = h2.join().unwrap();

            // Exactly one writer must win and the other must fail with a conflict error
            // without silently clobbering the winner's file.
            assert_ne!(
                r1.is_ok(),
                r2.is_ok(),
                "iter {iter}: expected one Ok and one Err, got r1={r1:?} r2={r2:?}"
            );
            let final_text = fs::read_to_string(target.join("report.md")).unwrap();
            if r1.is_ok() {
                assert_eq!(final_text, content_a);
                let err = r2.unwrap_err();
                assert!(err.contains("already exist"), "unexpected err: {err}");
            } else {
                assert_eq!(final_text, content_b);
                let err = r1.unwrap_err();
                assert!(err.contains("already exist"), "unexpected err: {err}");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn meta_router_strategies_quota_capabilities_and_opt_in_fallback() {
        let cfg = json!({
            "providers": {
                "claude": {
                    "enabled": true,
                    "command": ["/bin/sh"],
                    "env": {"ANTHROPIC_API_KEY": "k1"},
                    "models": [{"id": "claude-main", "label": "Claude Main", "isDefault": true}]
                },
                "work-claude": {
                    "extends": "claude",
                    "enabled": true,
                    "command": ["/bin/sh"],
                    "env": {"ANTHROPIC_API_KEY": "k2"},
                    "models": [{"id": "claude-work", "label": "Claude Work", "isDefault": true}]
                },
                "codex": {
                    "enabled": true,
                    "command": ["/bin/sh"],
                    "env": {"OPENAI_API_KEY": "k3"},
                    "models": [{"id": "codex-default", "label": "Codex Default", "isDefault": true}]
                },
                "custom-codex": {
                    "extends": "codex",
                    "enabled": true,
                    "command": ["/bin/sh"],
                    "env": {"OPENAI_API_KEY": "k4"},
                    "models": [{"id": "codex-alt", "label": "Codex Alt", "isDefault": true}]
                },
                "grok": {
                    "enabled": true,
                    "command": ["/bin/sh"],
                    "env": {"XAI_API_KEY": "k5"},
                    "models": [{"id": "grok-1", "label": "Grok 1", "isDefault": true}]
                },
                "antigravity": { "enabled": false },
                "disabled-codex": {
                    "extends": "codex",
                    "enabled": false,
                    "command": ["/bin/sh"]
                },
                "unsigned-claude": {
                    "extends": "claude",
                    "enabled": true,
                    "command": ["/bin/sh"],
                    "env": {"CLAUDE_CONFIG_DIR": "/nonexistent-aries-test-dir-for-unsigned"}
                }
            }
        });

        // 1. `different_provider` from `work-claude` excludes ONLY `work-claude`, allowing `claude` (same family).
        let diff_prov = resolve_route_with_quota(
            &cfg,
            Some("work-claude"),
            &RouteSpec {
                strategy: "different_provider".into(),
                exclude_providers: vec!["codex".into(), "custom-codex".into(), "grok".into()],
                ..Default::default()
            },
            |_| None,
        )
        .unwrap();
        assert_eq!(diff_prov.provider, "claude");
        assert_eq!(diff_prov.family, "claude");
        assert!(!diff_prov.used_fallback);

        // 2. `different_family` from `work-claude` (custom extends of claude) excludes ALL claude-family accounts!
        let diff_fam = resolve_route_with_quota(
            &cfg,
            Some("work-claude"),
            &RouteSpec {
                strategy: "different_family".into(),
                ..Default::default()
            },
            |_| None,
        )
        .unwrap();
        assert_ne!(diff_fam.family, "claude");
        assert!(diff_fam.reason.contains("different_family"));
        assert!(!diff_fam.used_fallback);

        // 3. `preferQuota`: ranks highest minimum remaining % across windows first;
        //    providers without cached quota rank neutrally at 50% (beating low-quota 10%, losing to 82%).
        let quota_fn = |prov: &str| -> Option<Value> {
            match prov {
                "codex" => Some(json!({
                    "windows": [
                        {"id": "5h", "usedPct": 90.0},
                        {"id": "weekly", "usedPct": 20.0}
                    ]
                })),
                "custom-codex" => Some(json!({
                    "windows": [
                        {"id": "5h", "usedPct": 18.0},
                        {"id": "weekly", "usedPct": 12.0}
                    ]
                })),
                "grok" => None, // No cached quota -> neutral 50%
                _ => None,
            }
        };
        let best_quota = resolve_route_with_quota(
            &cfg,
            Some("work-claude"),
            &RouteSpec {
                strategy: "different_family".into(),
                prefer_quota: true,
                ..Default::default()
            },
            quota_fn,
        )
        .unwrap();
        assert_eq!(best_quota.provider, "custom-codex");
        assert_eq!(best_quota.model.as_deref(), Some("codex-alt"));
        assert!(
            best_quota.reason.contains("82%"),
            "expected 82% min remaining quota in reason: {}",
            best_quota.reason
        );

        // Exclude `custom-codex` (82%): `grok` (no cached quota = neutral 50%) MUST beat `codex` (10% min remaining)!
        let neutral_beats_low = resolve_route_with_quota(
            &cfg,
            Some("work-claude"),
            &RouteSpec {
                strategy: "different_family".into(),
                prefer_quota: true,
                exclude_providers: vec!["custom-codex".into()],
                ..Default::default()
            },
            quota_fn,
        )
        .unwrap();
        assert_eq!(neutral_beats_low.provider, "grok");

        // 4. `requireCapabilities`: filters strictly against provider::capabilities(family).
        let need_rewind = resolve_route_with_quota(
            &cfg,
            Some("codex"),
            &RouteSpec {
                strategy: "different_family".into(),
                require_capabilities: vec!["canRewindFiles".into()],
                ..Default::default()
            },
            |_| None,
        )
        .unwrap();
        assert_eq!(need_rewind.family, "claude");

        let need_sandbox = resolve_route_with_quota(
            &cfg,
            Some("claude"),
            &RouteSpec {
                strategy: "different_family".into(),
                require_capabilities: vec!["hasReadOnlySandbox".into()],
                ..Default::default()
            },
            |_| None,
        )
        .unwrap();
        assert_eq!(need_sandbox.family, "codex");

        // 5. Unsatisfiable route WITHOUT fallback MUST fail (zero silent fallback).
        let no_fb = resolve_route_with_quota(
            &cfg,
            Some("claude"),
            &RouteSpec {
                strategy: "different_family".into(),
                require_capabilities: vec!["canRewindFiles".into()],
                ..Default::default()
            },
            |_| None,
        );
        assert!(no_fb.is_err(), "must not silently fall back when fallback is absent");

        // 6. Same unsatisfiable route WITH opt-in `fallback` skips disabled entries and picks first ready fallback.
        let with_fb = resolve_route_with_quota(
            &cfg,
            Some("claude"),
            &RouteSpec {
                strategy: "different_family".into(),
                require_capabilities: vec!["canRewindFiles".into()],
                fallback: vec!["disabled-codex".into(), "custom-codex:codex-alt".into()],
                ..Default::default()
            },
            |_| None,
        )
        .unwrap();
        assert_eq!(with_fb.provider, "custom-codex");
        assert_eq!(with_fb.model.as_deref(), Some("codex-alt"));
        assert!(with_fb.used_fallback);
        assert!(with_fb.reason.contains("fallback"));

        // 7. Explicit `to` + opt-in `route.fallback` falls back ONLY when fallback is explicitly provided.
        let disabled_no_fb = resolve_target_or_route_with_quota(
            &cfg,
            Some("claude"),
            Some("disabled-codex"),
            None,
            |_| None,
        );
        assert!(disabled_no_fb.is_err());

        let (fb_p, fb_f, _, fb_m, fb_reason, fb_used, _) = resolve_target_or_route_with_quota(
            &cfg,
            Some("claude"),
            Some("disabled-codex"),
            Some(&json!({"fallback": ["codex"]})),
            |_| None,
        )
        .unwrap();
        assert_eq!((fb_p.as_str(), fb_f, fb_m.as_deref()), ("codex", "codex", Some("codex-default")));
        assert!(fb_used);
        assert!(fb_reason.unwrap().contains("fallback"));

        // 8. Signed-in candidates preferred over unsigned candidates even when unsigned has high quota.
        if std::env::var("ANTHROPIC_API_KEY").is_err()
            && std::env::var("ANTHROPIC_AUTH_TOKEN").is_err()
            && std::env::var("ANTHROPIC_BASE_URL").is_err()
        {
            let signed_pref = resolve_route_with_quota(
                &cfg,
                Some("codex"),
                &RouteSpec {
                    strategy: "different_family".into(),
                    prefer_quota: true,
                    exclude_providers: vec!["grok".into(), "work-claude".into()],
                    ..Default::default()
                },
                |p| match p {
                    "unsigned-claude" => Some(json!({"windows": [{"id": "5h", "usedPct": 1.0}]})),
                    "claude" => Some(json!({"windows": [{"id": "5h", "usedPct": 70.0}]})),
                    _ => None,
                },
            )
            .unwrap();
            assert_eq!(signed_pref.provider, "claude");
        }
    }

    #[test]
    fn route_shorthand_parses_directives_and_rejects_unknown_tokens() {
        assert_eq!(parse_route_shorthand("codex").unwrap(), None);
        let s1 = parse_route_shorthand("route:different_provider").unwrap().unwrap();
        assert_eq!(s1.strategy, "different_provider");
        assert!(!s1.prefer_quota);

        let s2 = parse_route_shorthand("route:different_family+prefer_quota,cap:enforcesReadOnly,fallback:codex")
            .unwrap()
            .unwrap();
        assert_eq!(s2.strategy, "different_family");
        assert!(s2.prefer_quota);
        assert_eq!(s2.require_capabilities, vec!["enforcesReadOnly"]);
        assert_eq!(s2.fallback, vec!["codex"]);

        assert!(parse_route_shorthand("route:").is_err());
        assert!(parse_route_shorthand("route:unknown_mode").is_err());
        assert!(crate::provider::policy::is_safe_aries_orch_cli(
            "aries delegate --route different_family --prefer-quota --require enforcesReadOnly --fallback codex --context clean --attach README.md --no-notify \"Check\""
        ));
    }

    #[cfg(unix)]
    #[test]
    fn context_file_attachment_validates_allowed_roots_and_blocks_traversal() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let ws = tmp.path().join("workspace");
        let outside = tmp.path().join("outside");
        let board_shared = board_shared_dir(&home, "root-1");
        let board_run = board_runs_dir(&home, "root-1").join("w1");
        let other_board = board_shared_dir(&home, "root-other");
        for d in [&ws, &outside, &board_shared, &board_run, &other_board] {
            fs::create_dir_all(d).unwrap();
        }
        fs::write(ws.join("notes.md"), "Workspace note content").unwrap();
        fs::write(board_shared.join("shared.md"), "Shared board content").unwrap();
        fs::write(board_run.join("draft.md"), "Isolated run draft").unwrap();
        fs::write(outside.join("secret.txt"), "TOP SECRET").unwrap();
        fs::write(other_board.join("other.md"), "OTHER BOARD SECRET").unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), ws.join("leak.txt")).unwrap();

        let ws_str = ws.to_str().unwrap();
        // Allowed: relative inside workspace, abs inside board/shared, abs inside board/runs
        let ok_ws = read_attached_context_file(&home, "root-1", ws_str, "notes.md").unwrap();
        assert!(ok_ws.contains("Workspace note content"));
        let ok_shared = read_attached_context_file(
            &home,
            "root-1",
            ws_str,
            board_shared.join("shared.md").to_str().unwrap(),
        )
        .unwrap();
        assert!(ok_shared.contains("Shared board content"));
        let ok_run = read_attached_context_file(
            &home,
            "root-1",
            ws_str,
            board_run.join("draft.md").to_str().unwrap(),
        )
        .unwrap();
        assert!(ok_run.contains("Isolated run draft"));

        // Rejected: .. traversal, absolute outside path, symlink escape, other conversation's board
        assert!(read_attached_context_file(&home, "root-1", ws_str, "../outside/secret.txt").is_err());
        assert!(
            read_attached_context_file(&home, "root-1", ws_str, outside.join("secret.txt").to_str().unwrap())
                .is_err()
        );
        assert!(read_attached_context_file(&home, "root-1", ws_str, "leak.txt").is_err());
        assert!(
            read_attached_context_file(
                &home,
                "root-1",
                ws_str,
                other_board.join("other.md").to_str().unwrap()
            )
            .is_err()
        );
    }
}
