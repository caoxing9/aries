use super::super::{MAX_BOARD_SOURCE_BYTES, is_safe_id, now, root_of, truncate_chars};
use super::artifacts::{read_bounded_preview_reader, validate_rel_path};
use crate::{
    host::Host,
    state::{State, id},
};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use serde_json::json;
use std::{
    fs,
    io::{ErrorKind, Read, Write},
    path::{Component, Path, PathBuf},
};

pub(crate) fn board_dir(home: &Path, board_id: &str) -> PathBuf {
    home.join("boards").join(board_id)
}

pub(crate) fn board_shared_dir(home: &Path, board_id: &str) -> PathBuf {
    board_dir(home, board_id).join("shared")
}

pub(crate) fn board_runs_dir(home: &Path, board_id: &str) -> PathBuf {
    board_dir(home, board_id).join("runs")
}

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

pub(in crate::orchestration) fn ensure_board(
    host: &mut Host,
    board_id: &str,
    workspace_dir: &str,
) -> Result<PathBuf, String> {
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
) -> (bool, Option<PathBuf>) {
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
) -> (bool, Option<PathBuf>) {
    let existed = state.boards.remove(board_id).is_some();
    let dir = if is_safe_id(board_id) {
        let shared = board_shared_dir(home, board_id);
        shared.exists().then_some(shared)
    } else {
        None
    };
    (existed, dir)
}

fn validated_isolated_run_dir(home: &Path, run_dir: &str) -> Option<PathBuf> {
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

pub(crate) async fn remove_dirs_blocking(paths: Vec<PathBuf>) {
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

pub(super) fn summarize_board_text(body: &str) -> String {
    let collapsed: String = body
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .join(" ");
    truncate_chars(&collapsed, 180)
}

pub(super) fn content_digest_hex(bytes: &[u8]) -> String {
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x84222325cbf29ce4;
    for &b in bytes {
        h1 ^= u64::from(b);
        h1 = h1.wrapping_mul(0x100000001b3);
        h2 ^= u64::from(b).wrapping_add(0x9e);
        h2 = h2.wrapping_mul(0x100000001b3);
        h2 = h2.rotate_left(7);
    }
    format!("{h1:016x}{h2:016x}")
}

pub(crate) fn shared_entry_name(rel: &str) -> Result<String, String> {
    let clean = validate_rel_path(rel)?;
    let mut comps = clean.components();
    let first = comps.next();
    let second = comps.next();
    let third = comps.next();
    match (first, second, third) {
        (Some(Component::Normal(dir)), Some(Component::Normal(name)), None) if dir == "shared" => {
            name.to_str()
                .filter(|s| !s.is_empty() && *s != "." && *s != "..")
                .map(str::to_owned)
                .ok_or_else(|| "Invalid board item filename".to_owned())
        }
        _ => Err("Board item path escapes shared directory".into()),
    }
}

pub(super) enum SharedDirLookup {
    Open(Dir),
    Missing,
}

pub(super) fn open_board_shared_dir_opt(
    home: &Path,
    board_id: &str,
) -> Result<SharedDirLookup, String> {
    if !is_safe_id(board_id) {
        return Err("Invalid boardId".into());
    }
    let home_dir = match Dir::open_ambient_dir(home, ambient_authority()) {
        Ok(d) => d,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(SharedDirLookup::Missing),
        Err(e) => return Err(format!("Service home directory is unavailable: {e}")),
    };
    let open_real_subdir = |parent: &Dir, name: &str| -> Result<Option<Dir>, String> {
        let meta = match parent.symlink_metadata(name) {
            Ok(m) => m,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("Could not inspect board directory: {e}")),
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err("Board directory path must not be a symlink".into());
        }
        match parent.open_dir(name) {
            Ok(d) => Ok(Some(d)),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("Could not open board directory: {e}")),
        }
    };
    let Some(boards_dir) = open_real_subdir(&home_dir, "boards")? else {
        return Ok(SharedDirLookup::Missing);
    };
    let Some(bdir) = open_real_subdir(&boards_dir, board_id)? else {
        return Ok(SharedDirLookup::Missing);
    };
    let Some(shared_dir) = open_real_subdir(&bdir, "shared")? else {
        return Ok(SharedDirLookup::Missing);
    };
    Ok(SharedDirLookup::Open(shared_dir))
}

pub(super) fn open_board_shared_dir(home: &Path, board_id: &str) -> Result<Dir, String> {
    match open_board_shared_dir_opt(home, board_id)? {
        SharedDirLookup::Open(d) => Ok(d),
        SharedDirLookup::Missing => Err("Board directory no longer exists".into()),
    }
}

pub(super) fn write_board_entry_atomic(
    shared_dir: &Dir,
    filename: &str,
    bytes: &[u8],
) -> Result<(), String> {
    let tmp_name = format!(".tmp-{}.part", id());
    {
        let mut f = shared_dir
            .open_with(&tmp_name, OpenOptions::new().create_new(true).write(true))
            .map_err(|e| format!("Could not stage board file: {e}"))?;
        if let Err(e) = f.write_all(bytes).and_then(|()| f.sync_all()) {
            drop(f);
            let _ = shared_dir.remove_file(&tmp_name);
            return Err(format!("Could not write board file: {e}"));
        }
    }
    if let Err(e) = shared_dir.rename(&tmp_name, shared_dir, filename) {
        let _ = shared_dir.remove_file(&tmp_name);
        return Err(format!("Could not persist board file: {e}"));
    }
    Ok(())
}

pub(super) fn remove_board_item_entry(shared_dir: &Dir, rel: &str) -> Result<(), String> {
    let filename = shared_entry_name(rel)?;
    match shared_dir.remove_file(&filename) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Could not remove board file {filename}: {e}")),
    }
}

pub(super) fn read_bounded_preview_from_shared(
    shared_dir: &Dir,
    filename: &str,
    max_bytes: usize,
) -> Result<(String, bool, bool, u64), String> {
    let sym = shared_dir
        .symlink_metadata(filename)
        .map_err(|_| "Board item file no longer exists".to_owned())?;
    if sym.file_type().is_symlink() || !sym.is_file() {
        return Err("Board item file must be a regular file".into());
    }
    let mut file = shared_dir
        .open(filename)
        .map_err(|_| "Board item file no longer exists".to_owned())?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Could not read file: {e}"))?;
    if !meta.is_file() {
        return Err("Board item file must be a regular file".into());
    }
    read_bounded_preview_reader(&mut file, meta.len(), max_bytes)
}

pub(super) fn board_entry_equals_bytes(shared_dir: &Dir, rel: &str, expected: &[u8]) -> bool {
    let Ok(filename) = shared_entry_name(rel) else {
        return false;
    };
    let Ok(sym) = shared_dir.symlink_metadata(&filename) else {
        return false;
    };
    if sym.file_type().is_symlink() || !sym.is_file() || sym.len() != expected.len() as u64 {
        return false;
    }
    if sym.len() as usize > MAX_BOARD_SOURCE_BYTES {
        return false;
    }
    let Ok(mut file) = shared_dir.open(&filename) else {
        return false;
    };
    let Ok(meta) = file.metadata() else {
        return false;
    };
    if !meta.is_file() || meta.len() != expected.len() as u64 {
        return false;
    }
    let mut buf = [0u8; 8192];
    let mut offset = 0usize;
    loop {
        match file.read(&mut buf) {
            Ok(0) => return offset == expected.len(),
            Ok(n) => {
                if offset + n > expected.len() || buf[..n] != expected[offset..offset + n] {
                    return false;
                }
                offset += n;
            }
            Err(_) => return false,
        }
    }
}
