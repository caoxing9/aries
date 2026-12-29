use super::{
    SETTLE_WAITS_MS,
    exec::{CommandOutput, GH_UNAUTH, ReadError, Runner, exec_system, read_capped, strings},
    parse::{MAX_DIFF_BYTES, check_json, discussion, repo_of_remote, shows, valid_repo},
    run_with,
};
use serde_json::json;
use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

type ExecHandler = Box<dyn Fn(&Path, &[String]) -> Result<CommandOutput, String> + Send + Sync>;

struct MockRunner {
    gh_installed: Mutex<bool>,
    ran_gh: Mutex<Vec<Vec<String>>>,
    ran_git: Mutex<Vec<Vec<String>>>,
    sleeps: Mutex<Vec<u64>>,
    handler: ExecHandler,
}

impl MockRunner {
    fn new(
        handler: impl Fn(&Path, &[String]) -> Result<CommandOutput, String> + Send + Sync + 'static,
    ) -> Self {
        Self {
            gh_installed: Mutex::new(true),
            ran_gh: Mutex::new(Vec::new()),
            ran_git: Mutex::new(Vec::new()),
            sleeps: Mutex::new(Vec::new()),
            handler: Box::new(handler),
        }
    }

    fn set_gh_installed(&self, installed: bool) {
        *self.gh_installed.lock().unwrap() = installed;
    }

    fn gh_calls(&self) -> Vec<Vec<String>> {
        self.ran_gh.lock().unwrap().clone()
    }

    fn git_calls(&self) -> Vec<Vec<String>> {
        self.ran_git.lock().unwrap().clone()
    }

    fn recorded_sleeps(&self) -> Vec<u64> {
        self.sleeps.lock().unwrap().clone()
    }
}

impl Runner for MockRunner {
    fn gh_path(&self) -> Option<PathBuf> {
        (*self.gh_installed.lock().unwrap()).then(|| PathBuf::from("/opt/homebrew/bin/gh"))
    }

    fn exec<'a>(
        &'a self,
        program: &'a Path,
        args: &'a [String],
    ) -> Pin<Box<dyn Future<Output = Result<CommandOutput, String>> + Send + 'a>> {
        if program == Path::new("git") {
            self.ran_git.lock().unwrap().push(args.to_vec());
        } else {
            self.ran_gh.lock().unwrap().push(args.to_vec());
        }
        let result = (self.handler)(program, args);
        Box::pin(async move { result })
    }

    fn sleep<'a>(&'a self, ms: u64) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        self.sleeps.lock().unwrap().push(ms);
        Box::pin(async {})
    }
}

fn ok(stdout: impl Into<String>) -> Result<CommandOutput, String> {
    Ok(CommandOutput {
        code: 0,
        stdout: stdout.into(),
        stderr: String::new(),
    })
}

fn fail(code: i32, stderr: impl Into<String>) -> Result<CommandOutput, String> {
    Ok(CommandOutput {
        code,
        stdout: String::new(),
        stderr: stderr.into(),
    })
}

#[test]
fn valid_repo_and_repo_of_remote_enforce_strict_segments_and_formats() {
    assert!(valid_repo("caoxing9/aries"));
    assert!(valid_repo("org.name/repo_1-2.3"));
    assert!(!valid_repo(""));
    assert!(!valid_repo("onlyone"));
    assert!(!valid_repo("a/b/c"));
    assert!(!valid_repo("/name"));
    assert!(!valid_repo("owner/"));
    assert!(!valid_repo("./repo"));
    assert!(!valid_repo("../repo"));
    assert!(!valid_repo("owner/."));
    assert!(!valid_repo("owner/.."));
    assert!(!valid_repo("owner/bad space"));
    assert!(!valid_repo("owner/bad$char"));
    let hundred = "a".repeat(100);
    let over = "a".repeat(101);
    assert!(valid_repo(&format!("{hundred}/{hundred}")));
    assert!(!valid_repo(&format!("{over}/repo")));
    assert!(!valid_repo(&format!("owner/{over}")));

    assert_eq!(
        repo_of_remote("git@github.com:caoxing9/aries.git\n").as_deref(),
        Some("caoxing9/aries")
    );
    assert_eq!(
        repo_of_remote("ssh://git@github.com/caoxing9/aries.git/").as_deref(),
        Some("caoxing9/aries")
    );
    assert_eq!(
        repo_of_remote("https://github.com/caoxing9/aries///").as_deref(),
        Some("caoxing9/aries")
    );
    assert_eq!(
        repo_of_remote("https://github.com/caoxing9/aries.git").as_deref(),
        Some("caoxing9/aries")
    );
    assert_eq!(
        repo_of_remote("https://gitlab.com/caoxing9/aries.git"),
        None
    );
    assert_eq!(
        repo_of_remote("https://github.com/caoxing9/aries/extra"),
        None
    );
    assert_eq!(repo_of_remote("https://github.com/caoxing9/.."), None);
}

#[test]
fn discussion_merges_comments_and_meaningful_reviews_sorted_ascending() {
    let raw = json!({
        "comments": [
            {"author": {"login": "alice"}, "body": "second", "createdAt": "2026-11-16T03:00:00Z"},
            {"author": {"login": "bob"}, "body": "first", "createdAt": "2026-11-16T01:00:00Z"}
        ],
        "reviews": [
            {"author": {"login": "carol"}, "body": "   ", "state": "COMMENTED", "submittedAt": "2026-11-16T01:30:00Z"},
            {"author": {"login": "dave"}, "body": "", "state": "APPROVED", "submittedAt": "2026-11-16T02:00:00Z"},
            {"author": {"login": "erin"}, "body": "", "state": "CHANGES_REQUESTED", "submittedAt": "2026-11-16T04:00:00Z"},
            {"author": {"login": "frank"}, "body": "nit", "state": "COMMENTED", "submittedAt": "2026-11-16T02:30:00Z"}
        ]
    });
    assert_eq!(
        discussion(&raw),
        vec![
            json!({"author": "bob", "body": "first", "at": "2026-11-16T01:00:00Z", "review": ""}),
            json!({"author": "dave", "body": "", "at": "2026-11-16T02:00:00Z", "review": "APPROVED"}),
            json!({"author": "frank", "body": "nit", "at": "2026-11-16T02:30:00Z", "review": "COMMENTED"}),
            json!({"author": "alice", "body": "second", "at": "2026-11-16T03:00:00Z", "review": ""}),
            json!({"author": "erin", "body": "", "at": "2026-11-16T04:00:00Z", "review": "CHANGES_REQUESTED"}),
        ]
    );
}

#[test]
fn check_json_maps_conclusions_states_and_fallback_fields() {
    assert_eq!(
        check_json(&json!({
            "name": "test",
            "workflowName": "CI",
            "conclusion": "SUCCESS",
            "detailsUrl": "https://github.com/a/b/runs/1"
        })),
        json!({
            "name": "test",
            "workflow": "CI",
            "state": "passed",
            "url": "https://github.com/a/b/runs/1"
        })
    );
    assert_eq!(
        check_json(&json!({
            "context": "lint",
            "state": "ERROR",
            "targetUrl": "https://ci.example/2"
        })),
        json!({
            "name": "lint",
            "workflow": "",
            "state": "failed",
            "url": "https://ci.example/2"
        })
    );
    for conclusion in [
        "FAILURE",
        "TIMED_OUT",
        "CANCELLED",
        "ACTION_REQUIRED",
        "STARTUP_FAILURE",
    ] {
        assert_eq!(
            check_json(&json!({"conclusion": conclusion}))["state"],
            "failed"
        );
    }
    assert_eq!(check_json(&json!({"state": "FAILURE"}))["state"], "failed");
    for conclusion in ["SKIPPED", "NEUTRAL", "STALE"] {
        assert_eq!(
            check_json(&json!({"conclusion": conclusion}))["state"],
            "skipped"
        );
    }
    assert_eq!(check_json(&json!({"state": "PENDING"}))["state"], "running");
}

#[test]
fn shows_reflects_each_pull_request_action() {
    assert!(!shows("squash", &json!({"state": "OPEN"})));
    assert!(shows("squash", &json!({"state": "MERGED"})));
    assert!(shows("merge", &json!({"state": "merged"})));
    assert!(shows("rebase", &json!({"state": "MERGED"})));
    assert!(shows("close", &json!({"state": "CLOSED"})));
    assert!(!shows("reopen", &json!({"state": "CLOSED"})));
    assert!(shows("reopen", &json!({"state": "OPEN"})));
    assert!(!shows("draft", &json!({"draft": false})));
    assert!(shows("draft", &json!({"draft": true})));
    assert!(shows("ready", &json!({"draft": false})));
    assert!(!shows("ready", &json!({"draft": true})));
    assert!(shows("other", &json!({})));
}

#[tokio::test]
async fn repo_pull_requests_match_mine_and_closed_semantics() {
    let runner = MockRunner::new(|program, _| {
        if program == Path::new("git") {
            ok("git@github.com:caoxing9/aries.git\n")
        } else {
            ok(json!([
                {
                    "number": 10,
                    "title": "Older",
                    "state": "OPEN",
                    "updatedAt": "2026-11-16T01:00:00Z",
                    "createdAt": "2026-11-15T01:00:00Z",
                    "isDraft": false,
                    "author": {"login": "alice"},
                    "url": "https://github.com/caoxing9/aries/pull/10",
                    "labels": [{"name": "bug"}]
                },
                {
                    "number": 12,
                    "title": "Newer",
                    "state": "OPEN",
                    "updatedAt": "2026-11-16T05:00:00Z",
                    "createdAt": "2026-11-15T05:00:00Z",
                    "isDraft": true,
                    "author": {"login": "bob"},
                    "url": "https://github.com/caoxing9/aries/pull/12",
                    "labels": []
                }
            ])
            .to_string())
        }
    });

    let answer = run_with(
        &json!({"op": "repo", "root": "/Users/me/aries", "state": "open", "limit": 80}),
        &runner,
    )
    .await
    .unwrap();
    let args = runner.gh_calls()[0].join(" ");
    assert!(args.contains("pr list --repo caoxing9/aries --state open"));
    assert!(!args.contains("--author"));
    assert!(answer.get("mine").is_none());
    assert_eq!(
        answer["local"],
        json!({"caoxing9/aries": "/Users/me/aries"})
    );
    assert_eq!(answer["items"][0]["number"], 12);
    assert_eq!(answer["items"][0]["draft"], true);
    assert_eq!(answer["items"][0]["state"], "open");
    assert_eq!(answer["items"][1]["number"], 10);
    assert_eq!(answer["items"][1]["labels"], json!(["bug"]));

    let mine_answer = run_with(
        &json!({"op": "repo", "root": "/Users/me/aries", "state": "merged", "limit": 80, "mine": true}),
        &runner,
    )
    .await
    .unwrap();
    let mine_args = runner.gh_calls()[1].join(" ");
    assert!(mine_args.contains("--author @me"));
    assert_eq!(mine_answer["mine"], true);

    let _ = run_with(
        &json!({"op": "repo", "root": "/Users/me/aries", "state": "closed", "limit": 80}),
        &runner,
    )
    .await
    .unwrap();
    assert!(
        runner.gh_calls()[2]
            .join(" ")
            .contains("--state closed --search -is:merged")
    );

    let _ = run_with(
        &json!({"op": "repo", "root": "/Users/me/aries", "state": "all", "limit": 80}),
        &runner,
    )
    .await
    .unwrap();
    assert!(!runner.gh_calls()[3].join(" ").contains("--search"));

    let _ = run_with(
        &json!({"op": "repo", "root": "/Users/me/aries", "state": "bogus", "limit": 80}),
        &runner,
    )
    .await
    .unwrap();
    assert!(runner.gh_calls()[4].join(" ").contains("--state open"));

    let no_remote = MockRunner::new(|_, _| fail(2, "fatal: No such remote 'origin'"));
    assert_eq!(
        run_with(
            &json!({"op": "repo", "root": "/Users/me/local", "state": "open", "limit": 80}),
            &no_remote,
        )
        .await
        .unwrap_err(),
        "This folder has no GitHub remote"
    );
}

#[tokio::test]
async fn act_polls_until_github_reflects_action_and_covers_all_action_commands() {
    let reads = Arc::new(AtomicUsize::new(0));
    let reads_clone = reads.clone();
    let runner = MockRunner::new(move |_, args| {
        if args.get(1).map(String::as_str) != Some("view") {
            return ok("");
        }
        let n = reads_clone.fetch_add(1, Ordering::SeqCst) + 1;
        let state = if n < 3 { "OPEN" } else { "MERGED" };
        ok(json!({"number": 349, "state": state}).to_string())
    });

    let answer = run_with(
        &json!({"op": "act", "repo": "caoxing9/aries", "number": 349, "action": "squash"}),
        &runner,
    )
    .await
    .unwrap();
    assert_eq!(answer["state"], "MERGED");
    assert_eq!(reads.load(Ordering::SeqCst), 3);
    assert_eq!(
        runner.gh_calls()[0].join(" "),
        "pr merge 349 --repo caoxing9/aries --squash"
    );
    assert_eq!(runner.recorded_sleeps(), vec![600, 1000]);

    let stuck_reads = Arc::new(AtomicUsize::new(0));
    let stuck_clone = stuck_reads.clone();
    let stuck_runner = MockRunner::new(move |_, args| {
        if args.get(1).map(String::as_str) != Some("view") {
            return ok("");
        }
        stuck_clone.fetch_add(1, Ordering::SeqCst);
        ok(json!({"number": 349, "state": "OPEN"}).to_string())
    });
    let stuck_answer = run_with(
        &json!({"op": "act", "repo": "caoxing9/aries", "number": 349, "action": "merge"}),
        &stuck_runner,
    )
    .await
    .unwrap();
    assert_eq!(stuck_answer["state"], "OPEN");
    assert_eq!(
        stuck_reads.load(Ordering::SeqCst),
        SETTLE_WAITS_MS.len() + 1
    );
    assert_eq!(stuck_runner.recorded_sleeps(), SETTLE_WAITS_MS.to_vec());

    for (action, expected_cmd, state, is_draft) in [
        ("merge", "pr merge 5 --repo a/b --merge", "MERGED", false),
        ("squash", "pr merge 5 --repo a/b --squash", "MERGED", false),
        ("rebase", "pr merge 5 --repo a/b --rebase", "MERGED", false),
        ("draft", "pr ready 5 --repo a/b --undo", "OPEN", true),
        ("ready", "pr ready 5 --repo a/b", "OPEN", false),
        ("close", "pr close 5 --repo a/b", "CLOSED", false),
        ("reopen", "pr reopen 5 --repo a/b", "OPEN", false),
    ] {
        let action_runner = MockRunner::new(move |_, args| {
            if args.get(1).map(String::as_str) == Some("view") {
                ok(json!({"number": 5, "state": state, "isDraft": is_draft}).to_string())
            } else {
                ok("")
            }
        });
        let res = run_with(
            &json!({"op": "act", "repo": "a/b", "number": 5, "action": action}),
            &action_runner,
        )
        .await
        .unwrap();
        assert_eq!(action_runner.gh_calls()[0].join(" "), expected_cmd);
        assert!(action_runner.recorded_sleeps().is_empty());
        assert_eq!(res["number"], 5);
    }
}

#[tokio::test]
async fn missing_gh_is_not_cached_and_recovers_after_enoent_and_reinstall() {
    let fail_once = Arc::new(Mutex::new(true));
    let fail_clone = fail_once.clone();
    let runner = MockRunner::new(move |program, _| {
        if program == Path::new("git") {
            return ok("git@github.com:caoxing9/aries.git\n");
        }
        let mut flag = fail_clone.lock().unwrap();
        if *flag {
            *flag = false;
            return Err("No such file or directory (os error 2)".to_owned());
        }
        ok("[]")
    });

    let req = json!({"op": "repo", "root": "/Users/me/aries", "state": "open", "limit": 10});
    assert!(run_with(&req, &runner).await.is_err());

    runner.set_gh_installed(false);
    let missing_err = run_with(&req, &runner).await.unwrap_err();
    assert!(missing_err.contains("not installed"), "{missing_err}");

    runner.set_gh_installed(true);
    let recovered = run_with(&req, &runner).await.unwrap();
    assert_eq!(recovered["items"], json!([]));
}

#[tokio::test]
async fn inbox_merges_review_requests_and_local_remotes_across_states() {
    let runner = MockRunner::new(|program, args| {
        if program == Path::new("git") {
            let root = args.get(1).map(String::as_str).unwrap_or_default();
            return match root {
                "/work/aries" => ok("git@github.com:caoxing9/aries.git\n"),
                "/work/aries-dup" => ok("https://github.com/caoxing9/aries\n"),
                "/work/no-remote" => fail(2, "fatal: No such remote"),
                _ => fail(1, "not a repo"),
            };
        }
        if args.iter().any(|a| a == "--review-requested") {
            return ok(
                json!([{"repository": {"nameWithOwner": "caoxing9/aries"}, "number": 7}])
                    .to_string(),
            );
        }
        ok(json!([
            {
                "repository": {"nameWithOwner": "caoxing9/aries"},
                "number": 7,
                "title": "Needs review",
                "url": "https://github.com/caoxing9/aries/pull/7",
                "isDraft": false,
                "author": {"login": "alice"},
                "updatedAt": "2026-11-16T05:00:00Z",
                "createdAt": "2026-11-16T01:00:00Z",
                "labels": [{"name": "core"}]
            },
            {
                "repository": {"nameWithOwner": "caoxing9/aries"},
                "number": 0,
                "title": "Ignored"
            }
        ])
        .to_string())
    });

    let open = run_with(
        &json!({
            "op": "inbox",
            "state": "open",
            "limit": 999,
            "roots": ["/work/aries", "/work/aries-dup", "/work/no-remote", "relative/path", "/work/../etc"]
        }),
        &runner,
    )
    .await
    .unwrap();
    assert_eq!(open["local"], json!({"caoxing9/aries": "/work/aries"}));
    assert_eq!(open["items"].as_array().unwrap().len(), 1);
    assert_eq!(open["items"][0]["reviewRequested"], true);
    assert_eq!(open["items"][0]["labels"], json!(["core"]));
    assert_eq!(runner.git_calls().len(), 3);
    assert!(
        runner
            .gh_calls()
            .iter()
            .any(|c| c.join(" ").contains("--limit 500"))
    );

    let asking_failed = MockRunner::new(|_, args| {
        if args.iter().any(|a| a == "--review-requested") {
            return fail(1, "secondary rate limit");
        }
        ok(json!([
            {
                "repository": {"nameWithOwner": "caoxing9/aries"},
                "number": 8,
                "title": "Still loads",
                "url": "https://github.com/caoxing9/aries/pull/8",
                "isDraft": false,
                "author": {"login": "alice"},
                "updatedAt": "2026-11-16T05:00:00Z",
                "createdAt": "2026-11-16T01:00:00Z",
                "labels": []
            }
        ])
        .to_string())
    });
    let degraded = run_with(
        &json!({"op": "inbox", "state": "open", "limit": 10, "roots": []}),
        &asking_failed,
    )
    .await
    .unwrap();
    assert_eq!(degraded["items"][0]["reviewRequested"], false);

    let merged_runner = MockRunner::new(|_, _| ok("[]"));
    let _ = run_with(
        &json!({"op": "inbox", "state": "merged", "limit": 0, "roots": []}),
        &merged_runner,
    )
    .await
    .unwrap();
    assert_eq!(merged_runner.gh_calls().len(), 1);
    let merged_args = merged_runner.gh_calls()[0].join(" ");
    assert!(merged_args.contains("--merged"));
    assert!(merged_args.contains("--limit 80"));

    let closed_runner = MockRunner::new(|_, _| ok("[]"));
    let _ = run_with(
        &json!({"op": "inbox", "state": "closed", "limit": -5, "roots": []}),
        &closed_runner,
    )
    .await
    .unwrap();
    assert_eq!(closed_runner.gh_calls().len(), 1);
    let closed_args = closed_runner.gh_calls()[0].join(" ");
    assert!(closed_args.contains("--state closed -- -is:merged"));
    assert!(closed_args.contains("--limit 1"));
}

#[tokio::test]
async fn diff_parses_structured_files_gates_patch_and_truncates_on_utf8_and_file_boundary() {
    let small_patch = [
        "diff --git a/src/lib.rs b/src/lib.rs",
        "index 1..2 100644",
        "--- a/src/lib.rs",
        "+++ b/src/lib.rs",
        "@@ -1,1 +1,2 @@",
        " keep",
        "+added",
    ]
    .join("\n");
    let small_clone = small_patch.clone();
    let runner = MockRunner::new(move |_, _| ok(small_clone.clone()));

    let without_patch = run_with(
        &json!({"op": "diff", "repo": "caoxing9/aries", "number": 42}),
        &runner,
    )
    .await
    .unwrap();
    assert_eq!(without_patch["truncated"], false);
    assert!(without_patch.get("patch").is_none());
    assert_eq!(without_patch["files"][0]["path"], "src/lib.rs");
    assert_eq!(without_patch["files"][0]["additions"], 1);

    let with_patch = run_with(
        &json!({"op": "diff", "repo": "caoxing9/aries", "number": 42, "includePatch": true}),
        &runner,
    )
    .await
    .unwrap();
    assert_eq!(with_patch["truncated"], false);
    assert_eq!(with_patch["patch"], small_patch);

    let first_file = "diff --git a/a.txt b/a.txt\n@@ -0,0 +1 @@\n+ok\n";
    let second_file = format!(
        "diff --git a/b.txt b/b.txt\n@@ -0,0 +1 @@\n+{}\n",
        "中".repeat(MAX_DIFF_BYTES / 2)
    );
    let huge = format!("{first_file}{second_file}");
    let huge_runner = MockRunner::new(move |_, _| ok(huge.clone()));
    let truncated = run_with(
        &json!({"op": "diff", "repo": "caoxing9/aries", "number": 42, "includePatch": true}),
        &huge_runner,
    )
    .await
    .unwrap();
    assert_eq!(truncated["truncated"], true);
    assert_eq!(truncated["patch"], first_file);
    assert_eq!(truncated["files"].as_array().unwrap().len(), 1);
    assert_eq!(truncated["files"][0]["path"], "a.txt");
}

#[tokio::test]
async fn view_checks_comment_actions_and_errors_match_contract() {
    let runner = MockRunner::new(|_, args| {
        match args.get(1).map(String::as_str) {
        Some("view") if args.last().map(String::as_str) == Some("statusCheckRollup") => ok(json!({
            "statusCheckRollup": [
                {"name": "ci", "workflowName": "Build", "conclusion": "SUCCESS", "detailsUrl": "https://u/1"}
            ]
        })
        .to_string()),
        Some("view") => ok(json!({
            "number": 9,
            "title": "Ship it",
            "state": "OPEN",
            "isDraft": false,
            "author": {"login": "alice"},
            "body": "desc",
            "url": "https://github.com/a/b/pull/9",
            "headRefName": "feat",
            "baseRefName": "main",
            "updatedAt": "2026-11-16T05:00:00Z",
            "createdAt": "2026-11-16T01:00:00Z",
            "additions": 10,
            "deletions": 2,
            "changedFiles": 3,
            "mergeable": "MERGEABLE",
            "reviewDecision": "APPROVED",
            "labels": [{"name": "ready"}],
            "assignees": [{"login": "bob"}],
            "comments": [{"author": {"login": "alice"}, "body": "hi", "createdAt": "2026-11-16T02:00:00Z"}],
            "reviews": []
        })
        .to_string()),
        _ => ok(""),
    }
    });

    let viewed = run_with(&json!({"op": "view", "repo": "a/b", "number": 9}), &runner)
        .await
        .unwrap();
    assert_eq!(viewed["head"], "feat");
    assert_eq!(viewed["base"], "main");
    assert_eq!(viewed["assignees"], json!(["bob"]));
    assert_eq!(viewed["comments"].as_array().unwrap().len(), 1);

    let checks = run_with(
        &json!({"op": "checks", "repo": "a/b", "number": 9}),
        &runner,
    )
    .await
    .unwrap();
    assert_eq!(checks["checks"][0]["state"], "passed");

    let commented = run_with(
        &json!({"op": "comment", "repo": "a/b", "number": 9, "body": "LGTM"}),
        &runner,
    )
    .await
    .unwrap();
    assert_eq!(commented["number"], 9);
    assert!(
        runner
            .gh_calls()
            .iter()
            .any(|c| c.join(" ") == "pr comment 9 --repo a/b --body LGTM")
    );

    assert_eq!(
        run_with(
            &json!({"op": "comment", "repo": "a/b", "number": 9, "body": "   "}),
            &runner
        )
        .await
        .unwrap_err(),
        "An empty comment"
    );
    assert_eq!(
        run_with(&json!({"op": "view", "repo": "bad", "number": 1}), &runner)
            .await
            .unwrap_err(),
        "Not a repository"
    );
    assert_eq!(
        run_with(&json!({"op": "view", "repo": "a/b", "number": 0}), &runner)
            .await
            .unwrap_err(),
        "Not a pull request"
    );
    assert_eq!(
        run_with(
            &json!({"op": "view", "repo": "a/b", "number": 1.5}),
            &runner
        )
        .await
        .unwrap_err(),
        "Not a pull request"
    );
    assert_eq!(
        run_with(
            &json!({"op": "act", "repo": "a/b", "number": 9, "action": "explode"}),
            &runner
        )
        .await
        .unwrap_err(),
        "Unknown action"
    );
    assert_eq!(
        run_with(
            &json!({"op": "repo", "root": "/a/../b", "state": "open", "limit": 10}),
            &runner
        )
        .await
        .unwrap_err(),
        "Not a folder"
    );

    let unauth = MockRunner::new(|_, _| {
        fail(
            4,
            "To get started with GitHub CLI, please run:  gh auth login",
        )
    });
    assert_eq!(
        run_with(&json!({"op": "view", "repo": "a/b", "number": 1}), &unauth)
            .await
            .unwrap_err(),
        GH_UNAUTH
    );

    let first_line = MockRunner::new(|_, _| fail(1, "\n  GraphQL: Not Found\nsecond line\n"));
    assert_eq!(
        run_with(
            &json!({"op": "view", "repo": "a/b", "number": 1}),
            &first_line
        )
        .await
        .unwrap_err(),
        "GraphQL: Not Found"
    );

    let empty_err = MockRunner::new(|_, _| fail(1, "   \n"));
    assert_eq!(
        run_with(
            &json!({"op": "view", "repo": "a/b", "number": 1}),
            &empty_err
        )
        .await
        .unwrap_err(),
        "gh failed"
    );

    let bad_json = MockRunner::new(|_, _| ok("not-json"));
    assert!(
        run_with(
            &json!({"op": "view", "repo": "a/b", "number": 1}),
            &bad_json
        )
        .await
        .unwrap_err()
        .starts_with("gh answered something else:")
    );
}

#[tokio::test]
async fn read_capped_and_exec_system_enforce_limits_and_capture_output() {
    let exact = vec![b'x'; 16];
    let ok_bytes = read_capped(exact.as_slice(), 16).await;
    assert!(matches!(ok_bytes, Ok(v) if v.len() == 16));

    let over = vec![b'x'; 17];
    let err = read_capped(over.as_slice(), 16).await;
    assert!(matches!(err, Err(ReadError::TooLarge)));

    let out = exec_system(Path::new("git"), &strings(&["--version"]))
        .await
        .unwrap();
    assert_eq!(out.code, 0);
    assert!(out.stdout.to_ascii_lowercase().contains("git version"));
}
