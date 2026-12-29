use super::{
    git::is_safe_readonly_git,
    isolated::is_safe_env_assignments,
    paths::advance_reachable_cwds,
    sed::{is_safe_readonly_sed, is_safe_sed_in_roots},
};
use crate::shell::{binary_basename, is_benign_devnull_redirect, parse_shell_statements};
use std::{collections::HashMap, path::Path};

pub fn is_safe_readonly_shell(cmd: &str) -> bool {
    let Some(stmts) = parse_shell_statements(cmd) else {
        return false;
    };
    let mut vars = HashMap::<String, String>::new();
    for stmt in &stmts {
        if stmt.pipeline.len() > 1 && stmt.pipeline.iter().any(|seg| !seg.env_vars.is_empty()) {
            return false;
        }
        for seg in &stmt.pipeline {
            if seg.has_unsafe_expansion || !is_safe_env_assignments(&seg.env_vars) {
                return false;
            }
            if !seg
                .redirects
                .iter()
                .all(|(op, target)| !target.contains('$') && is_benign_devnull_redirect(op, target))
            {
                return false;
            }
            if !seg.env_vars.is_empty() {
                if !seg.argv.is_empty() || !seg.redirects.is_empty() {
                    return false;
                }
                for assignment in &seg.env_vars {
                    let Some((key, value)) = literal_shell_assignment(assignment) else {
                        return false;
                    };
                    if vars.contains_key(&key) {
                        return false;
                    }
                    vars.insert(key, value);
                }
                continue;
            }
            if seg.argv.is_empty() {
                continue;
            }
            if seg.has_var_expansion && seg.argv.first().is_some_and(|word| word.contains('$')) {
                return false;
            }
            let argv = if seg.has_var_expansion {
                let Some(argv) = expand_literal_shell_argv(&seg.argv, &vars) else {
                    return false;
                };
                argv
            } else {
                seg.argv.clone()
            };
            if !is_safe_readonly_segment(&argv) {
                return false;
            }
        }
    }
    true
}

fn literal_shell_assignment(entry: &str) -> Option<(String, String)> {
    let (key, value) = entry.split_once('=')?;
    if key.is_empty()
        || !key
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        || value.is_empty()
        || value
            .chars()
            .any(|c| c.is_ascii_whitespace() || matches!(c, '$' | '`' | ';' | '|' | '&'))
    {
        return None;
    }
    Some((key.to_owned(), value.to_owned()))
}

fn expand_literal_shell_word(word: &str, vars: &HashMap<String, String>) -> Option<String> {
    if !word.contains('$') {
        return Some(word.to_owned());
    }
    let chars: Vec<char> = word.chars().collect();
    let mut out = String::with_capacity(word.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] != '$' {
            out.push(chars[i]);
            i += 1;
            continue;
        }
        i += 1;
        let (name, next) = if chars.get(i) == Some(&'{') {
            i += 1;
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            if i == start || chars.get(i) != Some(&'}') {
                return None;
            }
            (chars[start..i].iter().collect::<String>(), i + 1)
        } else {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            if i == start {
                return None;
            }
            (chars[start..i].iter().collect::<String>(), i)
        };
        let value = vars.get(&name)?;
        out.push_str(value);
        i = next;
    }
    Some(out)
}

fn expand_literal_shell_argv(
    argv: &[String],
    vars: &HashMap<String, String>,
) -> Option<Vec<String>> {
    argv.iter()
        .map(|word| expand_literal_shell_word(word, vars))
        .collect()
}

pub(super) fn is_safe_readonly_segment(argv: &[String]) -> bool {
    let refs: Vec<&str> = argv.iter().map(String::as_str).collect();
    let Some((&first, rest)) = refs.split_first() else {
        return false;
    };
    match binary_basename(first) {
        "git" => is_safe_readonly_git(rest, false),
        "ls" | "cat" | "head" | "tail" | "wc" | "pwd" | "which" | "stat" | "file" | "tree"
        | "grep" | "ag" | "nl" | "cut" | "uniq" | "tr" | "basename" | "dirname" | "realpath"
        | "uname" | "date" | "true" | "false" | "echo" | "printf" => true,
        "diff" => !rest.iter().any(|arg| {
            *arg == "--output"
                || arg.starts_with("--output=")
                || *arg == "-o"
                || arg.starts_with("-o")
        }),
        "rg" => !rest
            .iter()
            .any(|a| *a == "--pre" || a.starts_with("--pre=")),
        "fd" => !rest.iter().any(|a| {
            matches!(*a, "-x" | "-X" | "--exec" | "--exec-batch")
                || a.starts_with("--exec=")
                || a.starts_with("--exec-batch=")
                || (a.starts_with('-') && !a.starts_with("--") && a[1..].contains(['x', 'X']))
        }),
        "sort" => !rest.iter().any(|a| {
            *a == "-o"
                || a.starts_with("-o")
                || (a.starts_with('-') && !a.starts_with("--") && a[1..].contains('o'))
                || *a == "--output"
                || a.starts_with("--output=")
                || *a == "--compress-program"
                || a.starts_with("--compress-program=")
        }),
        "cd" => rest.len() == 1,
        "find" => !rest.iter().any(|a| {
            matches!(
                *a,
                "-delete"
                    | "-exec"
                    | "-execdir"
                    | "-ok"
                    | "-okdir"
                    | "-fprint"
                    | "-fprint0"
                    | "-fprintf"
                    | "-fls"
            )
        }),
        "sed" => is_safe_readonly_sed(rest),
        "aries" | "aries-service" => matches!(
            rest,
            ["--version"]
                | [
                    "worker",
                    "status" | "list" | "read" | "diff" | "artifacts",
                    ..
                ]
                | ["board", "list" | "read", ..]
                | ["delegate", "--help" | "-h"]
        ),
        _ => false,
    }
}

pub(super) fn is_safe_readonly_shell_in_roots(
    cmd: &str,
    start_cwd: &Path,
    read_roots: &[&Path],
) -> bool {
    let Some(stmts) = parse_shell_statements(cmd) else {
        return false;
    };
    let mut reachable_cwds = vec![start_cwd.to_path_buf()];
    for stmt in &stmts {
        for seg in &stmt.pipeline {
            if seg.has_unsafe_expansion
                || seg.has_var_expansion
                || !is_safe_env_assignments(&seg.env_vars)
            {
                return false;
            }
            if !seg
                .redirects
                .iter()
                .all(|(op, t)| is_benign_devnull_redirect(op, t))
            {
                return false;
            }
            let refs: Vec<&str> = seg.argv.iter().map(String::as_str).collect();
            let Some((&first, rest)) = refs.split_first() else {
                return false;
            };
            let bin = binary_basename(first);
            if bin == "cd" {
                if rest.len() != 1
                    || !advance_reachable_cwds(&mut reachable_cwds, rest[0], read_roots)
                {
                    return false;
                }
                continue;
            }
            if bin == "sed" {
                if !reachable_cwds
                    .iter()
                    .all(|cwd| is_safe_sed_in_roots(rest, cwd, read_roots))
                {
                    return false;
                }
                continue;
            }
            if !is_safe_readonly_segment(&seg.argv) {
                return false;
            }
        }
    }
    true
}
