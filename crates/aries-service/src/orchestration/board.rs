use super::*;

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
pub(super) fn ensure_board(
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

pub(crate) fn take_board_for_root(
    home: &Path,
    state: &mut State,
    board_id: &str,
) -> (bool, Option<std::path::PathBuf>) {
    let existed = state.boards.remove(board_id).is_some();
    let dir = if is_safe_id(board_id) {
        let dir = board_dir(home, board_id);
        dir.exists().then_some(dir)
    } else {
        None
    };
    (existed, dir)
}

pub(crate) fn take_board_shared_only(
    home: &Path,
    state: &mut State,
    board_id: &str,
) -> (bool, Option<std::path::PathBuf>) {
    let existed = state.boards.remove(board_id).is_some();
    let dir = if is_safe_id(board_id) {
        let shared = board_shared_dir(home, board_id);
        shared.exists().then_some(shared)
    } else {
        None
    };
    (existed, dir)
}

fn validated_isolated_run_dir(home: &Path, run_dir: &str) -> Option<std::path::PathBuf> {
    let trimmed = run_dir.trim();
    if trimmed.is_empty() {
        return None;
    }
    let boards_root = fs::canonicalize(home.join("boards")).unwrap_or_else(|_| home.join("boards"));
    let target = Path::new(trimmed);
    let resolved = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    (resolved.starts_with(&boards_root) && resolved != boards_root && resolved.is_dir())
        .then_some(resolved)
}

pub(crate) fn remove_isolated_run_dir(home: &Path, run_dir: &str) {
    if let Some(resolved) = validated_isolated_run_dir(home, run_dir) {
        let _ = fs::remove_dir_all(&resolved);
    }
}

pub(crate) async fn remove_isolated_run_dir_async(home: &Path, run_dir: &str) {
    let home = home.to_path_buf();
    let run_dir = run_dir.to_owned();
    let _ = tokio::task::spawn_blocking(move || remove_isolated_run_dir(&home, &run_dir)).await;
}

pub(crate) async fn remove_dirs_blocking(paths: Vec<std::path::PathBuf>) {
    if paths.is_empty() {
        return;
    }
    let _ = tokio::task::spawn_blocking(move || {
        for path in paths {
            let _ = fs::remove_dir_all(path);
        }
    })
    .await;
}

pub(super) fn sanitize_board_filename(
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
pub(super) fn validate_rel_path(raw: &str) -> Result<std::path::PathBuf, String> {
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

const PREVIEW_SKIP_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "__pycache__",
    "cache",
    "caches",
    "dist",
];

const FULL_COPY_SKIP_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "__pycache__",
    ".git",
    ".venv",
    "venv",
    "dist",
    "build",
];

/// Walks `run_dir` collecting regular non-symlink, non-hidden files up to `max_files` and `max_depth`.
/// Returns `(files, complete)` where `complete == false` whenever traversal hit `max_files`,
/// `max_depth` (with a deeper subdirectory present), or encountered any directory/metadata read error.
fn walk_run_dir_files(
    run_dir: &Path,
    max_files: usize,
    max_depth: usize,
    sort_entries: bool,
    skip_dirs: &[&str],
) -> (Vec<(String, fs::Metadata)>, bool) {
    let Ok(canon_root) = fs::canonicalize(run_dir) else {
        return (Vec::new(), false);
    };
    let mut complete = true;
    let mut results: Vec<(String, fs::Metadata)> = Vec::new();
    let mut stack: Vec<(std::path::PathBuf, usize)> = vec![(canon_root.clone(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        if depth > max_depth {
            complete = false;
            continue;
        }
        if results.len() >= max_files {
            complete = false;
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            complete = false;
            continue;
        };
        let mut children: Vec<fs::DirEntry> = Vec::new();
        for item in entries {
            match item {
                Ok(entry) => children.push(entry),
                Err(_) => complete = false,
            }
        }
        if sort_entries {
            children.sort_by_key(|e| e.file_name());
        }
        for entry in children {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                // Non-UTF-8 filename cannot be losslessly represented as a JSON/String path;
                // mark scan incomplete so full apply never deletes an uncopied native file.
                complete = false;
                continue;
            };
            if name_str.starts_with('.') {
                continue;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                complete = false;
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                if skip_dirs
                    .iter()
                    .any(|skip| name_str.eq_ignore_ascii_case(skip))
                {
                    continue;
                }
                if depth < max_depth {
                    stack.push((path, depth + 1));
                } else {
                    complete = false;
                }
            } else if meta.is_file() {
                if results.len() >= max_files {
                    complete = false;
                    break;
                }
                let Ok(rel) = path.strip_prefix(&canon_root) else {
                    complete = false;
                    continue;
                };
                let mut parts = Vec::new();
                let mut valid_utf8 = true;
                for c in rel.components() {
                    if let std::path::Component::Normal(p) = c {
                        if let Some(s) = p.to_str() {
                            parts.push(s);
                        } else {
                            valid_utf8 = false;
                            break;
                        }
                    }
                }
                if !valid_utf8 {
                    complete = false;
                    continue;
                }
                let rel_str = parts.join("/");
                if !rel_str.is_empty() {
                    results.push((rel_str, meta));
                }
            }
        }
    }
    results.sort_by(|a, b| a.0.cmp(&b.0));
    (results, complete)
}

/// Scans an `isolated-dir` worker's `run_dir` (bounded to 200 files, depth 8,
/// skipping hidden entries and build/cache directories) and returns
/// `[{ relativePath, sizeBytes, modifiedAt }]`.
pub(super) fn scan_run_dir_artifacts(run_dir: &Path) -> Vec<Value> {
    walk_run_dir_files(run_dir, 200, 8, true, PREVIEW_SKIP_DIRS)
        .0
        .into_iter()
        .map(|(relative_path, meta)| {
            let modified_at = meta
                .modified()
                .ok()
                .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339())
                .unwrap_or_else(|| chrono::Utc::now().to_rfc3339());
            json!({
                "relativePath": relative_path,
                "sizeBytes": meta.len(),
                "modifiedAt": modified_at,
            })
        })
        .collect()
}

/// Reads a bounded UTF-8 text preview from `file_path`, returning
/// `(content, truncated, is_binary, total_size_bytes)`.
pub(super) fn read_bounded_preview(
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
/// `run_dir` along with a `complete` flag indicating whether traversal finished
/// without hitting the file/depth limits or any directory/metadata read error.
pub(crate) fn list_all_run_dir_relative_paths_checked(run_dir: &Path) -> (Vec<String>, bool) {
    let (entries, complete) = walk_run_dir_files(run_dir, 10_000, 12, false, FULL_COPY_SKIP_DIRS);
    let mut results: Vec<String> = entries.into_iter().map(|(rel, _)| rel).collect();
    results.dedup();
    (results, complete)
}

/// Lists all regular relative file paths inside an `isolated-dir` worker's
/// `run_dir` (without the 200-file UI preview cap) for accurate full-apply checks.
#[cfg(test)]
pub(crate) fn list_all_run_dir_relative_paths(run_dir: &Path) -> Vec<String> {
    list_all_run_dir_relative_paths_checked(run_dir).0
}

/// Safely copies all or selected relative `paths` from an `isolated-dir` worker's
/// `run_dir` into `target_cwd`. Performs strict path-traversal & symlink-escape
/// rejection, pre-flight conflict checks, and atomic `persist_noclobber` when
/// `overwrite == false` so concurrent copies can never silently overwrite a file.
pub(crate) fn copy_isolated_dir_artifacts(
    run_dir: &Path,
    target_cwd: &Path,
    paths: Option<&[String]>,
    overwrite: bool,
) -> Result<Vec<String>, String> {
    let canon_run = fs::canonicalize(run_dir)
        .map_err(|_| "Worker run directory no longer exists".to_owned())?;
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
            let (all, _complete) = list_all_run_dir_relative_paths_checked(&canon_run);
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
            return Err(format!(
                "Path escapes worker run directory: {}",
                rel.display()
            ));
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

pub(super) fn merge_applied_paths(
    existing: Option<&Value>,
    newly_applied: &[String],
) -> Vec<String> {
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
