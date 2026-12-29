use super::ToolRequest;
use std::path::{Component, Path, PathBuf};

pub(super) fn allowed_roots<'a>(primary: &'a str, extra: &'a [String]) -> Vec<&'a Path> {
    std::iter::once(primary.trim())
        .chain(extra.iter().map(String::as_str).map(str::trim))
        .filter(|s| !s.is_empty())
        .map(Path::new)
        .collect()
}

pub(super) fn writes_within_roots(req: &ToolRequest<'_>, primary: &str, extra: &[String]) -> bool {
    if req.file_paths.is_empty() {
        return req.name == "apply_patch";
    }
    let roots = allowed_roots(primary, extra);
    req.file_paths
        .iter()
        .all(|p| path_within_any(p, &roots, true))
}

fn resolve_existing_prefix(path: &Path) -> Option<PathBuf> {
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = path;
    loop {
        if let Ok(canon) = std::fs::canonicalize(cur) {
            let mut out = canon;
            for part in tail.into_iter().rev() {
                out.push(part);
            }
            return Some(out);
        }
        match std::fs::symlink_metadata(cur) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            _ => return None,
        }
        let name = cur.file_name()?;
        tail.push(name.to_os_string());
        cur = cur.parent()?;
    }
}

pub(super) fn path_within_any(raw_path: &str, roots: &[&Path], allow_relative: bool) -> bool {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return false;
    }
    let p = Path::new(trimmed);
    if p.components().any(|c| matches!(c, Component::ParentDir)) {
        return false;
    }
    if p.is_absolute() {
        let resolved_p = resolve_existing_prefix(p);
        roots.iter().any(|root| {
            if let Ok(canon_root) = std::fs::canonicalize(root) {
                resolved_p
                    .as_ref()
                    .is_some_and(|rp| rp.starts_with(&canon_root))
            } else {
                p.starts_with(root)
            }
        })
    } else {
        if !allow_relative || trimmed.starts_with('~') {
            return false;
        }
        if let Some(primary) = roots.first()
            && let Ok(canon_root) = std::fs::canonicalize(primary)
        {
            return resolve_existing_prefix(&canon_root.join(p))
                .is_some_and(|resolved_rel| resolved_rel.starts_with(&canon_root));
        }
        true
    }
}

pub(super) fn same_canonical_path(candidate: &Path, target: &Path) -> bool {
    if candidate == target {
        return true;
    }
    match (
        std::fs::canonicalize(candidate),
        std::fs::canonicalize(target),
    ) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

pub(super) fn is_allowed_write_path(
    target: &str,
    run_p: &Path,
    ro_roots: &[&Path],
    allow_relative: bool,
) -> bool {
    if path_within_any(target, &[run_p], allow_relative) {
        return true;
    }
    if !ro_roots.is_empty() && path_within_any(target, ro_roots, false) {
        return false;
    }
    path_within_any(target, &[Path::new("/tmp")], false)
}

pub(super) fn paths_stay_in_worktree(args: &[&str], wt: &Path, ro_roots: &[&Path]) -> bool {
    for &arg in args {
        if arg.starts_with('-') {
            continue;
        }
        if arg.starts_with("~/") || arg == "~" {
            return false;
        }
        if arg.contains("../") || arg == ".." || arg.ends_with("/..") {
            return false;
        }
        if arg.starts_with('/')
            && !is_allowed_write_path(arg, wt, ro_roots, false)
            && arg != "/dev/null"
        {
            return false;
        }
    }
    true
}

pub(super) fn advance_reachable_cwds(
    reachable: &mut Vec<PathBuf>,
    target: &str,
    allowed_roots: &[&Path],
) -> bool {
    if target.is_empty() || target == "-" {
        return false;
    }
    let p = Path::new(target);
    let mut added: Vec<PathBuf> = Vec::new();
    for base in reachable.iter() {
        let next = if p.is_absolute() {
            p.to_path_buf()
        } else {
            base.join(p)
        };
        if !path_within_any(&next.to_string_lossy(), allowed_roots, false) {
            return false;
        }
        if !reachable.contains(&next) && !added.contains(&next) {
            added.push(next);
        }
    }
    if reachable.len() + added.len() > 16 {
        return false;
    }
    reachable.extend(added);
    true
}
