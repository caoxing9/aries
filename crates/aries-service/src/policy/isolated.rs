use super::{
    git::is_safe_worktree_git,
    paths::{
        advance_reachable_cwds, is_allowed_write_path, path_within_any, paths_stay_in_worktree,
    },
    readonly::{is_safe_readonly_segment, is_safe_readonly_shell_in_roots},
    sed::is_safe_sed_in_roots,
};
use crate::shell::{binary_basename, is_benign_devnull_redirect, parse_shell_statements};
use std::path::{Path, PathBuf};

pub fn is_safe_isolated_shell(
    cmd: &str,
    cmd_cwd: Option<&str>,
    run_dir: &str,
    workspace_dir: &str,
    board_shared_dir: Option<&str>,
    is_git_worktree: bool,
    aries_home: Option<&Path>,
) -> bool {
    let run_p = Path::new(run_dir);
    let tmp = Path::new("/tmp");
    let mut read_roots: Vec<&Path> = vec![run_p, tmp];
    let mut ro_roots: Vec<&Path> = Vec::new();
    let ws = workspace_dir.trim();
    if !ws.is_empty() && ws != run_dir {
        let p = Path::new(ws);
        read_roots.push(p);
        ro_roots.push(p);
    }
    if let Some(board) = board_shared_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let p = Path::new(board);
        read_roots.push(p);
        if board != run_dir {
            ro_roots.push(p);
        }
    }
    if let Some(home) = aries_home
        && home != run_p
    {
        ro_roots.push(home);
    }
    let mut reachable_cwds: Vec<PathBuf> = vec![
        cmd_cwd
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| run_p.to_path_buf()),
    ];
    if let Some(cwd) = cmd_cwd.map(str::trim).filter(|s| !s.is_empty())
        && !path_within_any(cwd, &[run_p], true)
    {
        if !is_git_worktree
            && path_within_any(cwd, &read_roots, false)
            && is_safe_readonly_shell_in_roots(cmd, Path::new(cwd), &read_roots)
        {
            return true;
        }
        return false;
    }
    let Some(stmts) = parse_shell_statements(cmd) else {
        return false;
    };
    for stmt in &stmts {
        for seg in &stmt.pipeline {
            if seg.has_unsafe_expansion
                || seg.has_var_expansion
                || !is_safe_env_assignments(&seg.env_vars)
            {
                return false;
            }
            for (op, target) in &seg.redirects {
                if is_benign_devnull_redirect(op, target) {
                    continue;
                }
                if op == "<" {
                    continue;
                }
                if !is_allowed_write_path(target, run_p, &ro_roots, true) {
                    return false;
                }
            }
            if seg.argv.first().map(|s| binary_basename(s)) == Some("cd") {
                if seg.argv.len() != 2
                    || !advance_reachable_cwds(&mut reachable_cwds, &seg.argv[1], &[run_p])
                {
                    return false;
                }
                continue;
            }
            if !is_safe_isolated_segment(
                &seg.argv,
                &seg.env_vars,
                run_p,
                &reachable_cwds,
                &read_roots,
                &ro_roots,
            ) {
                return false;
            }
        }
    }
    true
}

fn has_target_dir_flag(args: &[&str]) -> bool {
    for &a in args {
        if a == "--" {
            break;
        }
        if a == "--target-directory" || a.starts_with("--target-directory=") {
            return true;
        }
        if a.starts_with('-') && !a.starts_with("--") && a[1..].contains('t') {
            return true;
        }
    }
    false
}

fn positional_path_args<'a>(args: &[&'a str]) -> Vec<&'a str> {
    let mut out = Vec::new();
    let mut after_dd = false;
    for &a in args {
        if !after_dd && a == "--" {
            after_dd = true;
            continue;
        }
        if after_dd || !a.starts_with('-') {
            out.push(a);
        }
    }
    out
}

pub(super) fn is_safe_env_assignments(vars: &[String]) -> bool {
    vars.iter().all(|entry| {
        let key = entry.split_once('=').map_or(entry.as_str(), |(k, _)| k);
        let upper = key.to_ascii_uppercase();
        !matches!(
            upper.as_str(),
            "PATH"
                | "IFS"
                | "ENV"
                | "BASH_ENV"
                | "ZDOTDIR"
                | "NODE_OPTIONS"
                | "PYTHONPATH"
                | "PYTHONSTARTUP"
                | "RUBYOPT"
                | "PERL5OPT"
                | "GIT_SSH"
                | "GIT_SSH_COMMAND"
                | "GIT_EXEC_PATH"
                | "GIT_PAGER"
                | "GIT_EXTERNAL_DIFF"
                | "GIT_EDITOR"
                | "GIT_SEQUENCE_EDITOR"
                | "GIT_ASKPASS"
                | "SSH_ASKPASS"
                | "PAGER"
                | "EDITOR"
                | "VISUAL"
        ) && !upper.starts_with("LD_")
            && !upper.starts_with("DYLD_")
            && !upper.starts_with("GIT_CONFIG_")
    })
}

fn is_safe_isolated_segment(
    argv: &[String],
    env_vars: &[String],
    wt: &Path,
    reachable_cwds: &[PathBuf],
    read_roots: &[&Path],
    ro_roots: &[&Path],
) -> bool {
    if !is_safe_env_assignments(env_vars) {
        return false;
    }
    let refs: Vec<&str> = argv.iter().map(String::as_str).collect();
    let Some((&first, rest)) = refs.split_first() else {
        return false;
    };
    let bin = binary_basename(first);
    if bin == "cd" {
        return rest.len() == 1
            && rest[0] != "-"
            && reachable_cwds.iter().all(|base| {
                let p = Path::new(rest[0]);
                let next = if p.is_absolute() {
                    p.to_path_buf()
                } else {
                    base.join(p)
                };
                path_within_any(&next.to_string_lossy(), &[wt], false)
            });
    }
    if bin == "git" {
        return is_safe_worktree_git(rest, wt);
    }
    if bin == "sed" {
        return reachable_cwds
            .iter()
            .all(|cwd| is_safe_sed_in_roots(rest, cwd, read_roots));
    }
    if is_safe_readonly_segment(argv) {
        return true;
    }
    match bin {
        "env" => {
            let mut idx = 0;
            let mut extra_env = Vec::new();
            while idx < rest.len() && (rest[idx].contains('=') || rest[idx].starts_with('-')) {
                let tok = rest[idx];
                if tok.contains('=') && !tok.starts_with('-') {
                    extra_env.push(tok.to_owned());
                } else {
                    if tok == "-S"
                        || tok == "--split-string"
                        || tok.starts_with("--split-string=")
                        || tok == "-C"
                        || tok == "--chdir"
                        || tok.starts_with("--chdir=")
                        || (tok.starts_with('-')
                            && !tok.starts_with("--")
                            && tok[1..].contains(['S', 'C']))
                    {
                        return false;
                    }
                    if tok == "-u" || tok == "--unset" {
                        idx += 1;
                    }
                }
                idx += 1;
            }
            if !is_safe_env_assignments(&extra_env) {
                return false;
            }
            if idx >= rest.len() {
                return rest.is_empty();
            }
            let inner: Vec<String> = rest[idx..].iter().map(|s| (*s).to_owned()).collect();
            is_safe_isolated_segment(&inner, &[], wt, reachable_cwds, read_roots, ro_roots)
        }
        "timeout" => {
            let mut idx = 0;
            while idx < rest.len() && rest[idx].starts_with('-') {
                idx += 1;
            }
            idx += 1;
            if idx >= rest.len() {
                return false;
            }
            let inner: Vec<String> = rest[idx..].iter().map(|s| (*s).to_owned()).collect();
            is_safe_isolated_segment(&inner, &[], wt, reachable_cwds, read_roots, ro_roots)
        }
        "echo" | "printf" | "test" | "[" | "jq" => true,
        "cp" => {
            if has_target_dir_flag(rest) {
                return false;
            }
            let path_args = positional_path_args(rest);
            if path_args.len() < 2 {
                return false;
            }
            let (sources, dest) = path_args.split_at(path_args.len() - 1);
            let dst = dest[0];
            !matches!(dst, "/" | "~")
                && is_allowed_write_path(dst, wt, ro_roots, true)
                && sources
                    .iter()
                    .all(|s| !matches!(*s, "/" | "~") && path_within_any(s, read_roots, true))
        }
        "mkdir" | "touch" | "mv" | "rm" | "tee" => {
            if bin == "mv" && has_target_dir_flag(rest) {
                return false;
            }
            let path_args = positional_path_args(rest);
            let tmp = Path::new("/tmp");
            !path_args.is_empty()
                && path_args.iter().all(|p| {
                    let pp = Path::new(*p);
                    !matches!(*p, "/" | "~" | ".")
                        && (bin != "rm" || (pp != wt && pp != tmp))
                        && is_allowed_write_path(p, wt, ro_roots, true)
                })
        }
        "cargo" => {
            !rest.iter().any(|a| {
                matches!(
                    *a,
                    "publish" | "login" | "logout" | "owner" | "yank" | "install" | "uninstall"
                )
            }) && paths_stay_in_worktree(rest, wt, ro_roots)
        }
        "npm" | "pnpm" | "yarn" | "bun" => {
            !rest.iter().any(|a| {
                matches!(
                    *a,
                    "publish"
                        | "unpublish"
                        | "login"
                        | "logout"
                        | "adduser"
                        | "owner"
                        | "access"
                        | "token"
                        | "deprecate"
                        | "whoami"
                        | "-g"
                        | "--global"
                )
            }) && paths_stay_in_worktree(rest, wt, ro_roots)
        }
        "npx" | "bunx" | "node" | "tsx" | "ts-node" | "vitest" | "jest" | "mocha" | "tsc"
        | "eslint" | "oxlint" | "oxfmt" | "prettier" | "biome" | "vite" | "esbuild" | "webpack"
        | "turbo" | "rustc" | "rustfmt" | "clippy-driver" | "pytest" | "python" | "python3"
        | "ruff" | "mypy" | "flake8" | "black" | "isort" | "make" | "cmake" | "ninja"
        | "gradle" | "gradlew" | "mvn" | "swift" | "xcodebuild" | "gofmt" | "golangci-lint"
        | "playwright" => paths_stay_in_worktree(rest, wt, ro_roots),
        "uv" | "poetry" => {
            !rest.iter().any(|a| matches!(*a, "publish" | "self"))
                && paths_stay_in_worktree(rest, wt, ro_roots)
        }
        "go" => {
            matches!(
                rest.first().copied(),
                Some(
                    "test"
                        | "build"
                        | "vet"
                        | "fmt"
                        | "run"
                        | "list"
                        | "doc"
                        | "mod"
                        | "env"
                        | "version"
                        | "generate"
                )
            ) && paths_stay_in_worktree(rest, wt, ro_roots)
        }
        _ => false,
    }
}
