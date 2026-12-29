use super::*;
use std::path::PathBuf;

fn run(cwd: &Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .current_dir(cwd)
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

#[tokio::test]
async fn a_worktree_off_the_remote_starts_from_what_it_has_now() {
    let dir = tempfile::tempdir().unwrap();
    let upstream = dir.path().join("upstream");
    std::fs::create_dir(&upstream).unwrap();
    run(&upstream, &["init", "-q", "-b", "main"]);
    run(&upstream, &["commit", "-q", "--allow-empty", "-m", "one"]);
    run(
        dir.path(),
        &["clone", "-q", upstream.to_str().unwrap(), "clone"],
    );
    let clone = dir.path().join("clone");
    // Merged after the clone last fetched.
    run(&upstream, &["commit", "-q", "--allow-empty", "-m", "two"]);
    let newest = run(&upstream, &["rev-parse", "HEAD"]);

    let home = dir.path().join("home");
    let project = json!({"projectRootPath": clone.to_str().unwrap()});
    let source = json!({"branchName": "feat", "baseBranch": "origin/main"});
    let workspace = worktree(&home, &project, &source).await.unwrap();
    let folder = PathBuf::from(workspace["workspaceDirectory"].as_str().unwrap());

    assert_eq!(run(&folder, &["rev-parse", "HEAD"]), newest);
    // Its own upstream comes with its first push, not `origin/main`.
    assert_eq!(
        run(
            &folder,
            &["config", "--get", "--default", "", "branch.feat.remote"]
        ),
        ""
    );
    // The local `main` is not moved.
    assert_ne!(run(&clone, &["rev-parse", "main"]), newest);
}

#[tokio::test]
async fn a_worktree_asked_of_no_branch_starts_from_the_remotes_main_one() {
    let dir = tempfile::tempdir().unwrap();
    let upstream = dir.path().join("upstream");
    std::fs::create_dir(&upstream).unwrap();
    run(&upstream, &["init", "-q", "-b", "main"]);
    run(&upstream, &["commit", "-q", "--allow-empty", "-m", "one"]);
    run(
        dir.path(),
        &["clone", "-q", upstream.to_str().unwrap(), "clone"],
    );
    let clone = dir.path().join("clone");
    // The folder on a branch of its own, behind what was merged since.
    run(&clone, &["switch", "-q", "-c", "old"]);
    run(&upstream, &["commit", "-q", "--allow-empty", "-m", "two"]);
    let newest = run(&upstream, &["rev-parse", "HEAD"]);

    let home = dir.path().join("home");
    let project = json!({"projectRootPath": clone.to_str().unwrap()});
    let workspace = worktree(&home, &project, &json!({})).await.unwrap();
    let folder = PathBuf::from(workspace["workspaceDirectory"].as_str().unwrap());

    assert_eq!(run(&folder, &["rev-parse", "HEAD"]), newest);
    assert_eq!(workspace["gitRuntime"]["baseBranch"], "origin/main");
}

#[tokio::test]
async fn workspace_snapshot_and_review_diff_capture_branch_status_and_changes() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    run(repo, &["init", "-q", "-b", "feat/test"]);
    std::fs::write(repo.join("a.txt"), "hello\n").unwrap();
    run(repo, &["add", "a.txt"]);
    run(repo, &["commit", "-q", "-m", "initial commit"]);

    let clean = workspace_snapshot(repo.to_str().unwrap(), 4_000)
        .await
        .expect("snapshot");
    assert!(clean.contains("Branch: feat/test"));
    assert!(clean.contains("Working tree: clean"));
    assert!(clean.contains("initial commit"));
    assert!(
        review_diff_context(repo.to_str().unwrap(), 4_000)
            .await
            .is_none()
    );

    std::fs::write(repo.join("a.txt"), "hello\nworld\n").unwrap();
    let dirty = workspace_snapshot(repo.to_str().unwrap(), 4_000)
        .await
        .expect("dirty snapshot");
    assert!(dirty.contains("M a.txt"));
    let diff = review_diff_context(repo.to_str().unwrap(), 4_000)
        .await
        .expect("review diff");
    assert!(diff.inline.contains("a.txt"));
    assert!(diff.inline.contains("+world"));
    assert!(diff.full_patch.is_none());

    // When inline limit is smaller than total diff, full_patch preserves omitted hunks.
    let truncated = review_diff_context(repo.to_str().unwrap(), 40)
        .await
        .expect("truncated review diff");
    assert!(truncated.inline.contains("truncated"));
    let full = truncated.full_patch.expect("full patch preserved");
    assert!(full.contains("+world"));
    assert!(truncated.total_bytes > 40);
}

#[tokio::test]
async fn review_patch_tracks_reverts_and_never_expands_the_original_scope() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    let source = repo.join("src");
    std::fs::create_dir(&source).unwrap();
    let file = source.join("code [1].rs");
    let outside = repo.join("private.txt");
    run(repo, &["init", "-q", "-b", "main"]);
    std::fs::write(&file, "base\n").unwrap();
    std::fs::write(&outside, "base\n").unwrap();
    run(repo, &["add", "."]);
    run(repo, &["commit", "-qm", "base"]);
    let cwd = source.to_str().unwrap();
    std::fs::write(&outside, "OUTSIDE\n").unwrap();
    std::fs::write(&file, "bug\n").unwrap();
    let diff = review_diff_context(cwd, 4000).await.unwrap();
    assert_eq!(diff.scope, ["code [1].rs"]);
    assert!(!diff.inline.contains("OUTSIDE"));
    let first = diff.patch.unwrap();
    std::fs::write(&file, "fix\n").unwrap();
    let second = review_patch(cwd, &diff.scope).await.unwrap();
    let index = std::fs::read(repo.join(".git/index")).unwrap();
    let objects = run(repo, &["count-objects", "-v"]);
    let change = second.since(cwd, &first).await.unwrap();
    assert!(
        change.contains("-bug") && change.contains("+fix"),
        "{change}"
    );
    assert!(!change.contains("OUTSIDE"));
    std::fs::write(&file, "base\n").unwrap();
    let third = review_patch(cwd, &diff.scope).await.unwrap();
    let change = third.since(cwd, &second).await.unwrap();
    assert!(
        change.contains("-fix") && change.contains("+base"),
        "{change}"
    );
    assert_eq!(third.since(cwd, &third).await.unwrap(), "");
    assert_eq!(std::fs::read(repo.join(".git/index")).unwrap(), index);
    assert_eq!(run(repo, &["count-objects", "-v"]), objects);
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    std::fs::write(file.join("private.txt"), "PRIVATE").unwrap();
    run(repo, &["add", "."]);
    assert!(review_patch(cwd, &diff.scope).await.is_none());
}

#[tokio::test]
async fn review_patch_bounds_large_changes_without_omitting_a_small_lockfile_edit() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    let file = repo.join("lock");
    run(repo, &["init", "-q", "-b", "main"]);
    let content = "entry = version\n".repeat(REVIEW_CAP / 16 + 1);
    std::fs::write(&file, &content).unwrap();
    run(repo, &["add", "."]);
    run(repo, &["commit", "-qm", "base"]);
    let cwd = repo.to_str().unwrap();
    std::fs::write(&file, format!("{content}extra\n")).unwrap();
    let diff = review_diff_context(cwd, 4000).await.unwrap();
    assert!(diff.inline.contains("+extra"));
    std::fs::write(&file, "removed\n").unwrap();
    let diff = review_diff_context(cwd, 4000).await.unwrap();
    assert!(diff.scope.is_empty() && diff.patch.is_none());
    assert!(diff.inline.contains("2 MiB of diff"));
    assert!(review_patch(cwd, &["../lock".to_owned()]).await.is_none());
    std::fs::write(repo.join(".gitattributes"), "lock filter=custom\n").unwrap();
    assert!(review_patch(cwd, &["lock".to_owned()]).await.is_none());
}

#[tokio::test]
async fn dirty_snapshot_baseline_visual_diff_selective_apply_and_worktree_setup() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    run(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(repo.join("base.txt"), "line1\nline2\nline3\nline4\n").unwrap();
    run(&repo, &["add", "base.txt"]);
    run(&repo, &["commit", "-q", "-m", "initial"]);

    // Configure optional `aries.json` worktreeSetup hook.
    let hook_cmd = r#"printf '%s|%s' "$ARIES_SOURCE_DIR" "$ARIES_WORKTREE_DIR" > .setup-marker"#;
    std::fs::write(
        repo.join("aries.json"),
        serde_json::to_string(&json!({ "worktreeSetup": hook_cmd })).unwrap(),
    )
    .unwrap();
    // Dirty tracked file + untracked file in parent repo.
    std::fs::write(repo.join("base.txt"), "line1_dirty\nline2\nline3\nline4\n").unwrap();
    std::fs::write(repo.join("notes.txt"), "parent draft\n").unwrap();
    let status_before = run(&repo, &["status", "--porcelain"]);
    let head_before = run(&repo, &["rev-parse", "HEAD"]);

    let home = dir.path().join("home");
    // Untrusted repo hook must NEVER execute automatically.
    let untrusted_wt =
        worktree_for_worker(&home, repo.to_str().unwrap(), None, "m2-untrusted", true)
            .await
            .expect("untrusted worktree");
    assert_eq!(untrusted_wt["setupResult"]["ok"], false);
    assert_eq!(untrusted_wt["setupResult"]["skipped"], true);
    assert_eq!(untrusted_wt["setupResult"]["requiresTrust"], true);
    assert!(
        !PathBuf::from(untrusted_wt["path"].as_str().unwrap())
            .join(".setup-marker")
            .exists()
    );
    remove_worker_worktree(
        repo.to_str().unwrap(),
        untrusted_wt["path"].as_str().unwrap(),
        true,
    )
    .await
    .expect("cleanup untrusted wt");

    // Explicitly trust this repo + exact hook command, then create the worker worktree.
    trust_worktree_setup(&home, repo.to_str().unwrap(), hook_cmd).expect("trust hook");
    let wt = worktree_for_worker(&home, repo.to_str().unwrap(), None, "m2-test", true)
        .await
        .expect("dirty snapshot worktree");
    assert_eq!(wt["fromDirty"], true);
    assert_eq!(wt["setupResult"]["ok"], true);
    // If `aries.json` changes the hook later, trust must no longer match.
    assert!(!is_worktree_setup_trusted(
        &home,
        repo.to_str().unwrap(),
        "echo tampered > .setup-marker"
    ));
    // Parent HEAD, working tree, and index must remain completely untouched.
    assert_eq!(run(&repo, &["rev-parse", "HEAD"]), head_before);
    assert_eq!(run(&repo, &["status", "--porcelain"]), status_before);

    let wt_dir = PathBuf::from(wt["path"].as_str().unwrap());
    let base_sha = wt["baseSha"].as_str().unwrap();
    let branch = wt["branch"].as_str().unwrap();
    // Worktree received parent's dirty edits + untracked files AND ran setup hook.
    assert_eq!(
        std::fs::read_to_string(wt_dir.join("base.txt")).unwrap(),
        "line1_dirty\nline2\nline3\nline4\n"
    );
    assert_eq!(
        std::fs::read_to_string(wt_dir.join("notes.txt")).unwrap(),
        "parent draft\n"
    );
    let marker = std::fs::read_to_string(wt_dir.join(".setup-marker")).unwrap();
    assert!(marker.contains(wt["repoRoot"].as_str().unwrap()));
    assert!(marker.contains(wt["path"].as_str().unwrap()));
    // Remove untracked setup marker before worker edits so diff stays clean.
    std::fs::remove_file(wt_dir.join(".setup-marker")).unwrap();

    // Worker edits `base.txt` and creates `added.txt`.
    std::fs::write(
        wt_dir.join("base.txt"),
        "line1_dirty\nline2\nline3\nline4_worker\n",
    )
    .unwrap();
    std::fs::write(wt_dir.join("added.txt"), "new file from worker\n").unwrap();

    // `worker_diff` captures ONLY incremental changes since dirty snapshot.
    let preview = worker_diff(wt_dir.to_str().unwrap(), base_sha)
        .await
        .expect("worker diff");
    let diff_paths: Vec<&str> = preview["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|f| f["path"].as_str())
        .collect();
    assert!(diff_paths.contains(&"base.txt"));
    assert!(diff_paths.contains(&"added.txt"));
    assert!(!diff_paths.contains(&"notes.txt"));

    // Selective per-file apply: apply ONLY `added.txt` first.
    let sel = apply_worker_worktree(
        repo.to_str().unwrap(),
        wt_dir.to_str().unwrap(),
        base_sha,
        Some(&["added.txt".to_owned()]),
    )
    .await
    .expect("selective apply");
    assert_eq!(sel["files"], json!(["added.txt"]));
    assert_eq!(
        std::fs::read_to_string(repo.join("added.txt")).unwrap(),
        "new file from worker\n"
    );
    // `base.txt` was not selected, so it still holds parent's dirty content.
    assert_eq!(
        std::fs::read_to_string(repo.join("base.txt")).unwrap(),
        "line1_dirty\nline2\nline3\nline4\n"
    );

    // Apply `base.txt` onto parent's still-dirty working tree cleanly.
    apply_worker_worktree(
        repo.to_str().unwrap(),
        wt_dir.to_str().unwrap(),
        base_sha,
        Some(&["base.txt".to_owned()]),
    )
    .await
    .expect("incremental dirty apply");
    assert_eq!(
        std::fs::read_to_string(repo.join("base.txt")).unwrap(),
        "line1_dirty\nline2\nline3\nline4_worker\n"
    );

    // Cleanup removes worktree and temporary `aries/worker-*` branch, never `main`.
    remove_worker_worktree(repo.to_str().unwrap(), wt_dir.to_str().unwrap(), true)
        .await
        .expect("remove worktree");
    assert!(!wt_dir.exists());
    delete_worker_branch(repo.to_str().unwrap(), branch)
        .await
        .expect("delete worker branch");
    delete_worker_branch(repo.to_str().unwrap(), "main")
        .await
        .expect("main must be ignored");
    let branches = run(&repo, &["branch", "--list"]);
    assert!(branches.contains("main"));
    assert!(!branches.contains(branch));
}

#[tokio::test]
async fn conflicting_apply_fails_and_leaves_target_clean_with_zero_markers() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    run(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(repo.join("conflict.txt"), "alpha\nbeta\ngamma\n").unwrap();
    run(&repo, &["add", "conflict.txt"]);
    run(&repo, &["commit", "-q", "-m", "base"]);

    let home = dir.path().join("home");
    let wt = worktree_for_worker(&home, repo.to_str().unwrap(), None, "conflict", false)
        .await
        .expect("worktree");
    let wt_dir = PathBuf::from(wt["path"].as_str().unwrap());
    let base_sha = wt["baseSha"].as_str().unwrap();

    // Worker modifies line 1.
    std::fs::write(wt_dir.join("conflict.txt"), "alpha_worker\nbeta\ngamma\n").unwrap();
    // Parent independently commits a conflicting change to line 1.
    std::fs::write(repo.join("conflict.txt"), "alpha_main\nbeta\ngamma\n").unwrap();
    run(&repo, &["add", "conflict.txt"]);
    run(&repo, &["commit", "-q", "-m", "main change"]);

    let err = apply_worker_worktree(
        repo.to_str().unwrap(),
        wt_dir.to_str().unwrap(),
        base_sha,
        None,
    )
    .await
    .expect_err("conflicting apply must fail");
    assert!(
        err.contains("untouched") || err.contains("conflict") || err.contains("patch"),
        "unexpected error: {err}"
    );
    // Target workspace MUST be completely unmodified with ZERO conflict markers.
    let after = std::fs::read_to_string(repo.join("conflict.txt")).unwrap();
    assert_eq!(after, "alpha_main\nbeta\ngamma\n");
    assert!(!after.contains("<<<<<<<"));
    assert_eq!(run(&repo, &["status", "--porcelain"]), "");
}

#[tokio::test]
async fn archived_worktree_cleanup_enforces_containment_cleanliness_and_restore() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&repo).unwrap();
    run(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(repo.join("README.md"), "hello\n").unwrap();
    run(&repo, &["add", "."]);
    run(&repo, &["commit", "-q", "-m", "init"]);

    assert!(!is_managed_worktree_path(&home, repo.to_str().unwrap()));
    assert!(!is_managed_worktree_path(
        &home,
        home.join("worktrees").to_str().unwrap()
    ));
    assert!(!is_managed_worktree_path(
        &home,
        &format!("{}/../repo", home.join("worktrees").display())
    ));

    let project = json!({"projectId": "p1", "projectRootPath": repo});
    let ws = worktree(&home, &project, &json!({})).await.unwrap();
    let wt_dir = ws["workspaceDirectory"].as_str().unwrap().to_owned();
    let branch = ws["gitRuntime"]["currentBranch"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(is_managed_worktree_path(&home, &wt_dir));
    assert_eq!(is_worktree_clean(&wt_dir).await, Ok(true));
    assert!(is_branch_merged(repo.to_str().unwrap(), &wt_dir, Some("main")).await);

    // Dirty worktree MUST be refused.
    std::fs::write(Path::new(&wt_dir).join("dirty.txt"), "unsaved\n").unwrap();
    assert_eq!(is_worktree_clean(&wt_dir).await, Ok(false));
    assert!(
        remove_archived_workspace_worktree(&home, repo.to_str().unwrap(), &wt_dir)
            .await
            .is_err()
    );
    assert!(Path::new(&wt_dir).exists());

    // Commit unmerged work -> not merged yet.
    run(Path::new(&wt_dir), &["add", "dirty.txt"]);
    run(Path::new(&wt_dir), &["commit", "-q", "-m", "wip"]);
    assert_eq!(is_worktree_clean(&wt_dir).await, Ok(true));
    assert!(!is_branch_merged(repo.to_str().unwrap(), &wt_dir, Some("main")).await);

    // Merge into main -> now merged and safe to clean while keeping the branch for restore.
    run(&repo, &["merge", "--no-edit", &branch]);
    assert!(is_branch_merged(repo.to_str().unwrap(), &wt_dir, Some("main")).await);
    remove_archived_workspace_worktree(&home, repo.to_str().unwrap(), &wt_dir)
        .await
        .expect("clean merged worktree removes safely");
    assert!(!Path::new(&wt_dir).exists());

    // Branch stays intact so `restore` brings it right back.
    restore(repo.to_str().unwrap(), &wt_dir, &branch)
        .await
        .expect("restore branch");
    assert_eq!(
        std::fs::read_to_string(Path::new(&wt_dir).join("dirty.txt")).unwrap(),
        "unsaved\n"
    );
}

#[tokio::test]
async fn diff_digest_tracks_untracked_subdirs_and_monorepo_subdirectories() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    run(repo, &["init", "-q", "-b", "main"]);
    let sub = repo.join("packages/sub");
    std::fs::create_dir_all(&sub).unwrap();
    std::fs::write(sub.join("tracked.txt"), "v1\n").unwrap();
    run(repo, &["add", "."]);
    run(repo, &["commit", "-q", "-m", "init"]);

    let sub_cwd = sub.to_str().unwrap();
    let d0 = diff_digest(sub_cwd).await.unwrap();

    let untracked_dir = sub.join("untracked/deep");
    std::fs::create_dir_all(&untracked_dir).unwrap();
    let nested = untracked_dir.join("note.txt");
    std::fs::write(&nested, "alpha\n").unwrap();
    let d1 = diff_digest(sub_cwd).await.unwrap();
    assert_ne!(d0, d1);

    std::fs::write(&nested, "beta!\n").unwrap();
    let d2 = diff_digest(sub_cwd).await.unwrap();
    assert_ne!(d1, d2);

    std::fs::write(sub.join("tracked.txt"), "v2\n").unwrap();
    let d3 = diff_digest(sub_cwd).await.unwrap();
    assert_ne!(d2, d3);
    std::fs::write(sub.join("tracked.txt"), "v3\n").unwrap();
    let d4 = diff_digest(sub_cwd).await.unwrap();
    assert_ne!(d3, d4);
}

#[tokio::test]
async fn diff_digest_tracks_large_dirty_repo_beyond_200_entries_and_unix_mode_changes() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    run(repo, &["init", "-q", "-b", "main"]);
    let script = repo.join("run.sh");
    std::fs::write(&script, "#!/bin/sh\necho v1\n").unwrap();
    run(repo, &["add", "."]);
    run(repo, &["commit", "-q", "-m", "init"]);

    let cwd = repo.to_str().unwrap();
    std::fs::write(&script, "#!/bin/sh\necho v2\n").unwrap();
    for i in 0..225 {
        std::fs::write(
            repo.join(format!("dirty_{i:03}.txt")),
            format!("init {i}\n"),
        )
        .unwrap();
    }
    let d0 = diff_digest(cwd).await.unwrap();

    let tail = repo.join("dirty_224.txt");
    std::fs::write(&tail, "updated content past entry 200\n").unwrap();
    let d1 = diff_digest(cwd).await.unwrap();
    assert_ne!(d0, d1);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&script).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).unwrap();
        let d2 = diff_digest(cwd).await.unwrap();
        assert_ne!(d1, d2);

        let mut tail_perms = std::fs::metadata(&tail).unwrap().permissions();
        tail_perms.set_mode(0o755);
        std::fs::set_permissions(&tail, tail_perms).unwrap();
        let d3 = diff_digest(cwd).await.unwrap();
        assert_ne!(d2, d3);

        let mut revert_perms = std::fs::metadata(&script).unwrap().permissions();
        revert_perms.set_mode(0o644);
        std::fs::set_permissions(&script, revert_perms).unwrap();
        let d4 = diff_digest(cwd).await.unwrap();
        assert_ne!(d3, d4);
    }
}

#[test]
fn parse_patch_handles_multi_file_modes_renames_binary_quoted_paths_and_hunk_boundaries() {
    assert!(parse_patch("").is_empty());
    assert!(parse_patch("commit preamble without diff header\n").is_empty());

    let multi = [
        "diff --git a/x.ts b/x.ts",
        "index 1..2 100644",
        "--- a/x.ts",
        "+++ b/x.ts",
        "@@ -1,2 +1,2 @@",
        " a",
        "-b",
        "+c",
        "diff --git a/n b/n",
        "new file mode 100644",
        "@@ -0,0 +1 @@",
        "+n",
        "diff --git a/gone.ts b/gone.ts",
        "deleted file mode 100644",
        "@@ -1,2 +0,0 @@",
        "-old1",
        "-old2",
        "diff --git a/old name.ts b/new name.ts",
        "similarity index 90%",
        "rename from old name.ts",
        "rename to new name.ts",
        "@@ -1,1 +1,1 @@",
        "-before",
        "+after",
        "diff --git a/img.png b/img.png",
        "new file mode 100644",
        "Binary files /dev/null and b/img.png differ",
    ]
    .join("\n");

    let files = parse_patch(&multi);
    assert_eq!(files.len(), 5);

    assert_eq!(files[0]["path"], "x.ts");
    assert!(files[0].get("oldPath").is_none());
    assert_eq!(files[0]["isNew"], false);
    assert_eq!(files[0]["isDeleted"], false);
    assert_eq!(files[0]["additions"], 1);
    assert_eq!(files[0]["deletions"], 1);
    assert_eq!(files[0]["status"], "ok");
    assert_eq!(
        files[0]["hunks"][0]["lines"],
        json!([
            {"type": "context", "content": "a"},
            {"type": "remove", "content": "b"},
            {"type": "add", "content": "c"}
        ])
    );

    assert_eq!(files[1]["path"], "n");
    assert_eq!(files[1]["isNew"], true);
    assert_eq!(files[1]["isDeleted"], false);
    assert_eq!(files[1]["additions"], 1);
    assert_eq!(files[1]["deletions"], 0);
    assert_eq!(files[1]["hunks"][0]["newCount"], 1);

    assert_eq!(files[2]["path"], "gone.ts");
    assert_eq!(files[2]["isNew"], false);
    assert_eq!(files[2]["isDeleted"], true);
    assert_eq!(files[2]["additions"], 0);
    assert_eq!(files[2]["deletions"], 2);

    assert_eq!(files[3]["path"], "new name.ts");
    assert_eq!(files[3]["oldPath"], "old name.ts");
    assert_eq!(files[3]["isNew"], false);
    assert_eq!(files[3]["isDeleted"], false);
    assert_eq!(files[3]["additions"], 1);
    assert_eq!(files[3]["deletions"], 1);

    assert_eq!(files[4]["path"], "img.png");
    assert_eq!(files[4]["isNew"], true);
    assert_eq!(files[4]["status"], "binary");
    assert_eq!(files[4]["hunks"], json!([]));
    assert_eq!(files[4]["additions"], 0);
    assert_eq!(files[4]["deletions"], 0);

    let formal_regression = [
        "diff --git a/doc.md b/doc.md",
        "--- a/doc.md",
        "+++ b/doc.md",
        "@@ -1,1 +1,1 @@",
        "---old",
        "+++new",
        "-- ",
        "2.45.0",
    ]
    .join("\n");
    let parsed_doc = parse_patch(&formal_regression);
    assert_eq!(parsed_doc.len(), 1);
    assert_eq!(parsed_doc[0]["deletions"], 1);
    assert_eq!(parsed_doc[0]["additions"], 1);
    assert_eq!(
        parsed_doc[0]["hunks"][0]["lines"],
        json!([
            {"type": "remove", "content": "--old"},
            {"type": "add", "content": "++new"}
        ])
    );

    let quoted_and_special = [
        r#"diff --git "a/\344\270\255\346\226\207.txt" "b/\344\270\255\346\226\207.txt""#,
        "@@ -1,1 +1,1 @@",
        "-old",
        "\\ No newline at end of file",
        "+new",
        r#"diff --git a/plain.txt "b/dir/quote\"name.txt""#,
        "similarity index 100%",
        "rename from plain.txt",
        r#"rename to "dir/quote\"name.txt""#,
        "diff --git a/dir b/file.rs b/dir b/file.rs",
        "@@ -1,1 +1,1 @@",
        "-a",
        "+b",
    ]
    .join("\n");
    let parsed_quoted = parse_patch(&quoted_and_special);
    assert_eq!(parsed_quoted.len(), 3);
    assert_eq!(parsed_quoted[0]["path"], "中文.txt");
    assert_eq!(parsed_quoted[0]["additions"], 1);
    assert_eq!(parsed_quoted[0]["deletions"], 1);
    assert_eq!(parsed_quoted[1]["oldPath"], "plain.txt");
    assert_eq!(parsed_quoted[1]["path"], "dir/quote\"name.txt");
    assert_eq!(parsed_quoted[1]["hunks"], json!([]));
    assert_eq!(parsed_quoted[2]["path"], "dir b/file.rs");
    assert!(parsed_quoted[2].get("oldPath").is_none());

    let batched = split_batched_diff(&quoted_and_special);
    assert!(batched.contains_key("中文.txt"));
    assert!(batched.contains_key("dir/quote\"name.txt"));
    assert!(batched.contains_key("dir b/file.rs"));

    let empty_modes = [
        "diff --git a/empty_new.txt b/empty_new.txt",
        "new file mode 100644",
        "index 0000000..e69de29",
        "diff --git a/empty_gone.txt b/empty_gone.txt",
        "deleted file mode 100644",
        "index e69de29..0000000",
    ]
    .join("\n");
    let parsed_empty = parse_patch(&empty_modes);
    assert_eq!(parsed_empty.len(), 2);
    assert_eq!(parsed_empty[0]["path"], "empty_new.txt");
    assert_eq!(parsed_empty[0]["isNew"], true);
    assert_eq!(parsed_empty[0]["isDeleted"], false);
    assert_eq!(parsed_empty[0]["hunks"], json!([]));
    assert_eq!(parsed_empty[1]["path"], "empty_gone.txt");
    assert_eq!(parsed_empty[1]["isNew"], false);
    assert_eq!(parsed_empty[1]["isDeleted"], true);
    assert_eq!(parsed_empty[1]["hunks"], json!([]));
}

#[test]
fn parse_patch_matches_formal_verify_and_github_page_regressions() {
    let formal_patch = [
        "diff --git a/doc.md b/doc.md",
        "--- a/doc.md",
        "+++ b/doc.md",
        "@@ -1,1 +1,1 @@",
        "---old",
        "+++new",
    ]
    .join("\n");
    let formal_files = parse_patch(&formal_patch);
    assert_eq!(formal_files.len(), 1);
    assert_eq!(formal_files[0]["path"], "doc.md");
    assert_eq!(formal_files[0]["deletions"], 1);
    assert_eq!(formal_files[0]["additions"], 1);
    assert_eq!(
        formal_files[0]["hunks"][0]["lines"],
        json!([
            {"type": "remove", "content": "--old"},
            {"type": "add", "content": "++new"}
        ])
    );

    let github_patch = [
        "diff --git a/x.ts b/x.ts",
        "index 1..2 100644",
        "--- a/x.ts",
        "+++ b/x.ts",
        "@@ -1,2 +1,2 @@",
        " a",
        "-b",
        "+c",
        "diff --git a/n b/n",
        "new file mode 100644",
        "@@ -0,0 +1 @@",
        "+n",
    ]
    .join("\n");
    let github_files = parse_patch(&github_patch);
    assert_eq!(github_files.len(), 2);
    assert_eq!(
        (
            github_files[0]["path"].as_str(),
            github_files[0]["additions"].as_u64(),
            github_files[0]["deletions"].as_u64(),
            github_files[0]["isNew"].as_bool(),
        ),
        (Some("x.ts"), Some(1), Some(1), Some(false))
    );
    assert_eq!(
        (
            github_files[1]["path"].as_str(),
            github_files[1]["additions"].as_u64(),
            github_files[1]["deletions"].as_u64(),
            github_files[1]["isNew"].as_bool(),
        ),
        (Some("n"), Some(1), Some(0), Some(true))
    );
    assert_eq!(
        github_files[0]["hunks"][0]["lines"]
            .as_array()
            .unwrap()
            .iter()
            .map(|line| line["type"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["context", "remove", "add"]
    );

    let crlf_patch = "diff --git a/a.rs b/b.rs\r\n@@ -1 +1 @@\r\n-old\r\n+new\r\n";
    let crlf_files = parse_patch(crlf_patch);
    assert_eq!(crlf_files.len(), 1);
    assert_eq!(crlf_files[0]["oldPath"], "a.rs");
    assert_eq!(crlf_files[0]["path"], "b.rs");
    assert_eq!(crlf_files[0]["additions"], 1);
    assert_eq!(crlf_files[0]["deletions"], 1);
}
