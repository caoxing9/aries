use std::path::{Component, Path, PathBuf};

pub(super) fn allowed_roots<'a>(primary: &'a str, extra: &'a [String]) -> Vec<&'a Path> {
    std::iter::once(primary.trim())
        .chain(extra.iter().map(String::as_str).map(str::trim))
        .filter(|s| !s.is_empty())
        .map(Path::new)
        .collect()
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

pub(super) fn path_within_any(raw_path: &str, roots: &[&Path]) -> bool {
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
        false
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
