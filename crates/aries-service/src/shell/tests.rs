use super::*;
use serde_json::json;

#[test]
fn extract_command_handles_strings_and_argv_arrays() {
    assert_eq!(extract_command(None), None);
    assert_eq!(extract_command(Some(&json!("   "))), None);
    assert_eq!(
        extract_command(Some(&json!("  git status  "))).as_deref(),
        Some("git status")
    );
    assert_eq!(
        extract_command(Some(&json!(["/bin/zsh", "-lc", "  echo hi  "]))).as_deref(),
        Some("echo hi")
    );
    assert_eq!(
        extract_command(Some(&json!([
            "/usr/bin/env",
            "FOO=1",
            "bash",
            "-l",
            "-c",
            "ls"
        ])))
        .as_deref(),
        Some("ls")
    );
    assert_eq!(
        extract_command(Some(&json!(["git", "commit", "-m", "it's ok", ""]))).as_deref(),
        Some("git commit -m 'it'\\''s ok' ''")
    );
    assert_eq!(extract_command(Some(&json!([]))), None);
    assert_eq!(extract_command(Some(&json!(42))), None);
}

#[test]
fn shell_quote_and_binary_helpers() {
    assert_eq!(shell_quote_if_needed(""), "''");
    assert_eq!(shell_quote_if_needed("plain/file_1.rs"), "plain/file_1.rs");
    assert_eq!(shell_quote_if_needed("two words"), "'two words'");
    assert_eq!(shell_quote_if_needed("a'b"), "'a'\\''b'");

    assert_eq!(binary_basename("/usr/local/bin/git"), "git");
    assert_eq!(binary_basename("cargo"), "cargo");
    assert_eq!(
        binary_name(&["/bin/rg".to_owned(), "foo".to_owned()]),
        Some("rg")
    );
    assert_eq!(binary_name(&[]), None);

    assert_eq!(
        unwrap_shell_argv(&["/usr/bin/env", "A=1", "zsh", "-lic", "echo 1"]),
        Some("echo 1")
    );
    assert_eq!(unwrap_shell_argv(&["python3", "-c", "print(1)"]), None);
}

#[test]
fn parses_pipelines_env_assignments_redirects_and_expansions() {
    let stmts = parse_shell_statements(
        "FOO=1 BAR=two cmd --arg \"hello $USER\" 2>&1 | grep ok >/dev/null && echo `id`",
    )
    .unwrap();
    assert_eq!(stmts.len(), 2);
    assert_eq!(stmts[0].pipeline.len(), 2);
    assert!(!stmts[0].heredoc_safe);

    let first = &stmts[0].pipeline[0];
    assert_eq!(first.env_vars, vec!["FOO=1", "BAR=two"]);
    assert_eq!(first.argv, vec!["cmd", "--arg", "hello $USER"]);
    assert_eq!(first.redirects, vec![("2>&".to_owned(), "1".to_owned())]);
    assert!(!first.has_unsafe_expansion);
    assert!(first.has_var_expansion);

    let second = &stmts[0].pipeline[1];
    assert_eq!(second.argv, vec!["grep", "ok"]);
    assert_eq!(
        second.redirects,
        vec![(">".to_owned(), "/dev/null".to_owned())]
    );
    assert!(!second.has_unsafe_expansion);
    assert!(!second.has_var_expansion);

    let third = &stmts[1].pipeline[0];
    assert_eq!(third.argv, vec!["echo", "`id`"]);
    assert!(third.has_unsafe_expansion);
}

#[test]
fn parses_wrappers_heredocs_continuations_and_comments() {
    let wrapped = parse_shell_statements("/bin/bash -c \"echo a | wc -l\"").unwrap();
    assert_eq!(wrapped.len(), 1);
    assert_eq!(wrapped[0].pipeline.len(), 2);
    assert_eq!(wrapped[0].pipeline[0].argv, vec!["echo", "a"]);
    assert_eq!(wrapped[0].pipeline[1].argv, vec!["wc", "-l"]);

    let quoted_hd = parse_shell_statements("cat <<-'EOF'\n\t$(not_executed)\n\tEOF").unwrap();
    assert_eq!(quoted_hd.len(), 1);
    assert!(quoted_hd[0].heredoc_safe);
    assert_eq!(quoted_hd[0].pipeline[0].argv, vec!["cat"]);

    let unquoted_ok = parse_shell_statements("cat <<EOF\nplain line\nEOF").unwrap();
    assert_eq!(unquoted_ok.len(), 1);
    assert!(unquoted_ok[0].heredoc_safe);

    let continued =
        parse_shell_statements("echo \\\n  hello # trailing comment\necho world").unwrap();
    assert_eq!(continued.len(), 2);
    assert_eq!(continued[0].pipeline[0].argv, vec!["echo", "hello"]);
    assert_eq!(continued[1].pipeline[0].argv, vec!["echo", "world"]);

    let form_feed = parse_shell_statements("echo \x0c hi").unwrap();
    assert_eq!(form_feed.len(), 1);
    assert_eq!(form_feed[0].pipeline[0].argv, vec!["echo", "hi"]);
}

#[test]
fn rejects_malformed_or_unsupported_syntax() {
    assert!(parse_shell_statements("").is_none());
    assert!(parse_shell_statements("echo 'unclosed").is_none());
    assert!(parse_shell_statements("echo \"unclosed").is_none());
    assert!(parse_shell_statements("(echo subshell)").is_none());
    assert!(parse_shell_statements("sleep 1 &").is_none());
    assert!(parse_shell_statements("| grep foo").is_none());
    assert!(parse_shell_statements("echo hi >").is_none());
    assert!(parse_shell_statements("cat <<EOF\n$(whoami)\nEOF").is_none());
    assert!(parse_shell_statements("cat <<'EOF'\nmissing terminator").is_none());
}

#[test]
fn env_assignment_and_devnull_redirect_predicates() {
    assert!(is_env_assignment("FOO=bar"));
    assert!(is_env_assignment("_A1="));
    assert!(!is_env_assignment("1BAD=x"));
    assert!(!is_env_assignment("=x"));
    assert!(!is_env_assignment("noequals"));

    assert!(is_benign_devnull_redirect(">", "/dev/null"));
    assert!(is_benign_devnull_redirect("2>", "/dev/null"));
    assert!(is_benign_devnull_redirect("&>", "/dev/null"));
    assert!(is_benign_devnull_redirect("2>&", "1"));
    assert!(!is_benign_devnull_redirect(">", "/tmp/out"));
    assert!(!is_benign_devnull_redirect(">>", "/dev/null"));
}
