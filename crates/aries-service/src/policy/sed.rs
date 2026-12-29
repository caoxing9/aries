use super::paths::path_within_any;
use std::path::Path;

pub(super) fn sed_file_operands<'a>(rest: &[&'a str]) -> Vec<&'a str> {
    let mut paths = Vec::new();
    let mut has_e = false;
    let mut after_dd = false;
    let mut idx = 0;
    while idx < rest.len() {
        let a = rest[idx];
        if !after_dd {
            if a == "--" {
                after_dd = true;
                idx += 1;
                continue;
            }
            if a == "-e" || a == "--expression" {
                has_e = true;
                idx += 2;
                continue;
            }
            if a.starts_with("--expression=")
                || (a.starts_with("-e") && a.len() > 2 && !a.starts_with("--"))
            {
                has_e = true;
                idx += 1;
                continue;
            }
            if a.starts_with('-') {
                idx += 1;
                continue;
            }
        }
        paths.push(a);
        idx += 1;
    }
    if has_e {
        paths
    } else if paths.len() >= 2 {
        paths[1..].to_vec()
    } else {
        Vec::new()
    }
}

pub(super) fn is_safe_readonly_sed(rest: &[&str]) -> bool {
    let mut has_quiet = false;
    let mut expressions: Vec<&str> = Vec::new();
    let mut positional: Vec<&str> = Vec::new();
    let mut i = 0;
    while i < rest.len() {
        let a = rest[i];
        if a == "-i" || a.starts_with("-i") || a == "--in-place" || a.starts_with("--in-place=") {
            return false;
        }
        if a == "-f" || a == "--file" || a.starts_with("--file=") {
            return false;
        }
        if a == "-n" || a == "--quiet" || a == "--silent" {
            has_quiet = true;
            i += 1;
            continue;
        }
        if a == "-e" || a == "--expression" {
            let Some(&expr) = rest.get(i + 1) else {
                return false;
            };
            expressions.push(expr);
            i += 2;
            continue;
        }
        if let Some(expr) = a.strip_prefix("--expression=") {
            expressions.push(expr);
            i += 1;
            continue;
        }
        if a == "-E" || a == "-r" || a == "--regexp-extended" || a == "--" {
            i += 1;
            continue;
        }
        if a.starts_with('-') {
            return false;
        }
        positional.push(a);
        i += 1;
    }
    if !has_quiet {
        return false;
    }
    if expressions.is_empty() {
        let Some(&expr) = positional.first() else {
            return false;
        };
        expressions.push(expr);
    }
    expressions
        .iter()
        .all(|expr| is_safe_readonly_sed_expr(expr))
}

fn is_safe_readonly_sed_expr(expr: &str) -> bool {
    if expr.is_empty() {
        return false;
    }
    let bytes = expr.as_bytes();
    let mut i = 0;
    let mut saw_cmd = false;
    while i < bytes.len() {
        while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b';') {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let parse_addr = |idx: &mut usize| -> Result<bool, ()> {
            if *idx >= bytes.len() {
                return Ok(false);
            }
            if bytes[*idx] == b'$' {
                *idx += 1;
                return Ok(true);
            }
            if bytes[*idx].is_ascii_digit() {
                while *idx < bytes.len() && bytes[*idx].is_ascii_digit() {
                    *idx += 1;
                }
                return Ok(true);
            }
            if bytes[*idx] == b'/' {
                *idx += 1;
                let mut closed = false;
                while *idx < bytes.len() {
                    let b = bytes[*idx];
                    *idx += 1;
                    if b == b'\\' {
                        if *idx < bytes.len() {
                            *idx += 1;
                        }
                    } else if b == b'/' {
                        closed = true;
                        break;
                    }
                }
                if !closed {
                    return Err(());
                }
                return Ok(true);
            }
            Ok(false)
        };

        let Ok(has_a1) = parse_addr(&mut i) else {
            return false;
        };
        if has_a1 {
            while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
                i += 1;
            }
            if i < bytes.len() && bytes[i] == b',' {
                i += 1;
                while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
                    i += 1;
                }
                match parse_addr(&mut i) {
                    Ok(true) => {}
                    _ => return false,
                }
            }
        }
        while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'!') {
            i += 1;
        }
        if i >= bytes.len() {
            return false;
        }
        if matches!(bytes[i], b'p' | b'q' | b'd' | b'=') {
            saw_cmd = true;
            i += 1;
        } else {
            return false;
        }
    }
    saw_cmd
}

pub(super) fn is_safe_sed_in_roots(
    rest: &[&str],
    effective_cwd: &Path,
    read_roots: &[&Path],
) -> bool {
    if !is_safe_readonly_sed(rest) {
        return false;
    }
    sed_file_operands(rest).into_iter().all(|arg| {
        if arg == "/dev/null" {
            return true;
        }
        if arg.starts_with("~/")
            || arg == "~"
            || arg.contains("../")
            || arg == ".."
            || arg.ends_with("/..")
        {
            return false;
        }
        let p = Path::new(arg);
        if p.is_absolute() {
            path_within_any(arg, read_roots, false)
        } else {
            let joined = effective_cwd.join(p);
            let joined_str = joined.to_string_lossy();
            path_within_any(&joined_str, read_roots, false)
        }
    })
}
