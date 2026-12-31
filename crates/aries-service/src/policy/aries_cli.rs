use super::{
    ToolRequest,
    classify::{is_read_tool, is_shell_tool},
    paths::same_canonical_path,
    readonly::is_safe_env_assignments,
    sed::{is_safe_readonly_sed, sed_file_operands},
};
use crate::shell::{
    binary_basename, binary_name, is_benign_devnull_redirect, parse_shell_statements,
};
use std::path::Path;

pub fn is_safe_aries_orch_cli(cmd: &str) -> bool {
    is_safe_aries_cli(cmd, is_aries_orch_argv)
}

pub(super) fn is_safe_aries_send_cli(cmd: &str) -> bool {
    is_safe_aries_cli(cmd, |argv| {
        is_aries_orch_argv(argv) && argv[1..].starts_with(&["worker".to_owned(), "send".to_owned()])
    })
}

fn is_safe_aries_cli(cmd: &str, ours: fn(&[String]) -> bool) -> bool {
    let Some(stmts) = parse_shell_statements(cmd) else {
        return false;
    };
    let mut saw_aries = false;
    for stmt in &stmts {
        match stmt.pipeline.as_slice() {
            [seg] => {
                if seg.has_unsafe_expansion || !is_safe_env_assignments(&seg.env_vars) {
                    return false;
                }
                if !seg
                    .redirects
                    .iter()
                    .all(|(op, t)| is_benign_devnull_redirect(op, t))
                {
                    return false;
                }
                let bin = binary_name(&seg.argv);
                if bin == Some("cd") && seg.argv.len() == 2 && seg.redirects.is_empty() {
                    continue;
                }
                if ours(&seg.argv) {
                    saw_aries = true;
                } else {
                    return false;
                }
            }
            [producer, consumer] => {
                if producer.has_unsafe_expansion
                    || consumer.has_unsafe_expansion
                    || !is_safe_env_assignments(&producer.env_vars)
                    || !is_safe_env_assignments(&consumer.env_vars)
                {
                    return false;
                }
                if !producer.redirects.is_empty()
                    || !consumer
                        .redirects
                        .iter()
                        .all(|(op, t)| is_benign_devnull_redirect(op, t))
                {
                    return false;
                }
                let ok_producer = match binary_name(&producer.argv) {
                    Some("cat") => producer.argv.len() == 1 && stmt.heredoc_safe,
                    Some("printf" | "echo") => true,
                    _ => false,
                };
                if ok_producer && ours(&consumer.argv) {
                    saw_aries = true;
                } else {
                    return false;
                }
            }
            _ => return false,
        }
    }
    saw_aries
}

fn is_aries_orch_argv(argv: &[String]) -> bool {
    let refs: Vec<&str> = argv.iter().map(String::as_str).collect();
    let Some((&first, rest)) = refs.split_first() else {
        return false;
    };
    if !matches!(binary_basename(first), "aries" | "aries-service") {
        return false;
    }
    matches!(
        rest,
        ["delegate", ..]
            | [
                "worker",
                "status"
                    | "list"
                    | "read"
                    | "send"
                    | "wait"
                    | "cancel"
                    | "diff"
                    | "artifacts"
                    | "apply"
                    | "cleanup",
                ..
            ]
            | ["board", "list" | "read" | "publish", ..]
            | ["subagent", "list" | "delete" | "cleanup" | "rm", ..]
    )
}

pub(super) fn is_reading_aries_skill(aries_home: &Path, req: &ToolRequest<'_>) -> bool {
    let skill_paths = [
        aries_home
            .join("skills")
            .join("aries-orchestration")
            .join("SKILL.md"),
        aries_home
            .join("orchestration-plugin")
            .join("skills")
            .join("aries-orchestration")
            .join("SKILL.md"),
    ];
    let matches_skill = |candidate: &str| {
        let p = Path::new(candidate.trim());
        skill_paths
            .iter()
            .any(|skill_path| same_canonical_path(p, skill_path))
    };
    if is_read_tool(req) && !req.file_paths.is_empty() {
        return req.file_paths.iter().all(|p| matches_skill(p));
    }
    if is_shell_tool(req)
        && let Some(cmd) = req.command.as_deref()
        && let Some(stmts) = parse_shell_statements(cmd)
        && stmts.len() == 1
        && stmts[0].pipeline.len() == 1
    {
        let seg = &stmts[0].pipeline[0];
        if seg.has_unsafe_expansion || !seg.redirects.is_empty() {
            return false;
        }
        let bin = binary_name(&seg.argv);
        if bin == Some("sed") {
            let rest: Vec<&str> = seg.argv.iter().skip(1).map(String::as_str).collect();
            if !is_safe_readonly_sed(&rest) {
                return false;
            }
            let file_args = sed_file_operands(&rest);
            return !file_args.is_empty() && file_args.iter().all(|p| matches_skill(p));
        }
        if matches!(bin, Some("cat" | "head" | "tail")) {
            let paths: Vec<&str> = seg
                .argv
                .iter()
                .skip(1)
                .map(String::as_str)
                .filter(|a| !a.starts_with('-'))
                .collect();
            return !paths.is_empty() && paths.iter().all(|p| matches_skill(p));
        }
    }
    false
}
