use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{process::Command, time::timeout};

async fn command_output(
    cwd: &str,
    program: &str,
    args: &[&str],
) -> Result<std::process::Output, String> {
    timeout(
        Duration::from_secs(90),
        Command::new(program)
            .args(args)
            .current_dir(cwd)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GH_PROMPT_DISABLED", "1")
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| format!("{program} timed out"))?
    .map_err(|error| error.to_string())
}

pub(crate) async fn run(args: &[&str], cwd: &Path) -> Result<String, String> {
    let output = timeout(
        Duration::from_secs(120),
        Command::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "git took longer than two minutes".to_owned())?
    .map_err(|error| format!("git: {error}"))?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned());
    }
    let said = String::from_utf8_lossy(&output.stderr);
    Err(said
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("git failed")
        .trim()
        .to_owned())
}

async fn command(cwd: &str, program: &str, args: &[&str]) -> Result<String, String> {
    let output = command_output(cwd, program, args).await?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .trim_end_matches('\n')
        .to_owned())
}

/// Runs a git command returning raw untrimmed stdout bytes (for `-z` NUL-delimited output),
/// with the same 90s timeout, non-interactive env, and `kill_on_drop(true)` cancellation as `command`.
async fn command_bytes(cwd: &str, args: &[&str]) -> Result<Vec<u8>, String> {
    let output = command_output(cwd, "git", args).await?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(if stderr.is_empty() {
            format!("git exited with status {}", output.status)
        } else {
            stderr
        });
    }
    Ok(output.stdout)
}

/// A changed file is shown whole up to this many changed lines and this
/// much patch, and a workspace's changes up to this much in all: past
/// that a file is listed with its counts and no lines. The agent and
/// `git` have the whole of it; a diff of a hundred megabytes, read again
/// every few seconds and sent to a phone, serves no one.
const LINES: u64 = 20_000;
const PATCH: usize = 1024 * 1024;
const PATCHES: usize = 8 * 1024 * 1024;

/// `command`, reading no more than `limit` of what it writes: `None` if
/// it had more to say, and it is stopped there.
async fn capped(
    cwd: &str,
    program: &str,
    args: &[&str],
    limit: usize,
) -> Result<Option<String>, String> {
    capped_env(cwd, program, args, limit, &[]).await
}

async fn capped_env(
    cwd: &str,
    program: &str,
    args: &[&str],
    limit: usize,
    extra_env: &[(&str, &str)],
) -> Result<Option<String>, String> {
    use tokio::io::AsyncReadExt;
    let mut child = Command::new(program)
        .args(args)
        .current_dir(cwd)
        .envs(extra_env.iter().copied())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| error.to_string())?;
    let stdout = child.stdout.take().ok_or("No command output")?;
    let mut bytes = Vec::new();
    timeout(
        Duration::from_secs(90),
        stdout.take(limit as u64 + 1).read_to_end(&mut bytes),
    )
    .await
    .map_err(|_| format!("{program} timed out"))?
    .map_err(|error| error.to_string())?;
    if bytes.len() > limit {
        let _ = child.kill().await;
        return Ok(None);
    }
    let output = timeout(Duration::from_secs(90), child.wait_with_output())
        .await
        .map_err(|_| format!("{program} timed out"))?
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

/// A changed file listed without its lines: `status` says why
/// (`too_large`, `binary`).
fn unshown(path: &str, status: &str, additions: u64, deletions: u64) -> Value {
    json!({"path":path,"hunks":[],"isNew":false,"isDeleted":false,
        "additions":additions,"deletions":deletions,"status":status})
}

fn hunk_range(value: &str) -> (u64, u64) {
    let (start, count) = value
        .trim_start_matches(['+', '-'])
        .split_once(',')
        .unwrap_or((value.trim_start_matches(['+', '-']), "1"));
    (
        start.parse().unwrap_or_default(),
        count.parse().unwrap_or_default(),
    )
}

/// Adds a worktree of `project` on a new branch, as `source` asks, and
/// answers the workspace it is. Awaited, not run in place: a checkout
/// of a large repository, or one with a hook that installs things,
/// takes as long as it takes, and the service goes on meanwhile.
pub async fn worktree(home: &Path, project: &Value, source: &Value) -> Result<Value, String> {
    let root = project["projectRootPath"]
        .as_str()
        .ok_or("Missing project directory")?;
    let id = crate::state::id();
    let default_branch = format!("aries/{}", &id[..12]);
    let branch = source["branchName"].as_str().unwrap_or(&default_branch);
    let base = match source["baseBranch"].as_str() {
        Some(base) => base.to_owned(),
        None => main_branch(root).await,
    };
    let base = base.as_str();
    if branch.starts_with('-') || base.starts_with('-') || branch.is_empty() || base.is_empty() {
        return Err("Invalid branch name".into());
    }
    refresh(root, base).await;
    let parent = home.join("worktrees");
    std::fs::create_dir_all(&parent).map_err(|error| error.to_string())?;
    let target = std::fs::canonicalize(parent)
        .map_err(|error| error.to_string())?
        .join(&id);
    let result = timeout(
        Duration::from_secs(15 * 60),
        Command::new("git")
            .current_dir(root)
            // Not tracking what it started from: a worktree off `origin/main`
            // would otherwise push to `main`, which `git push` refuses (and
            // should); the branch gets its own upstream when first pushed.
            .args(["worktree", "add", "--no-track", "-b", branch, "--"])
            .arg(&target)
            .arg(base)
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "Creating the worktree timed out".to_owned())?
    .map_err(|error| error.to_string())?;
    if !result.status.success() {
        return Err(String::from_utf8_lossy(&result.stderr).trim().into());
    }
    let directory = target.to_string_lossy();
    let mut workspace =
        crate::state::workspace_record(project, &id, &directory, branch, "worktree");
    workspace["gitRuntime"] = json!({"currentBranch":branch,"baseBranch":base});
    Ok(workspace)
}

/// The branch a worktree starts from when none is asked for: the remote's
/// main one (`origin/main`, as `origin/HEAD` names it, else `origin/main`
/// or `origin/master`), which is what was merged, not the folder's own
/// branch, which may be anything and of any age; with no remote, the
/// folder's `HEAD`.
async fn main_branch(root: &str) -> String {
    if let Ok(named) = command(
        root,
        "git",
        &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    )
    .await
        && !named.is_empty()
    {
        return named;
    }
    for branch in ["origin/main", "origin/master"] {
        let tracked = format!("refs/remotes/{branch}");
        if command(root, "git", &["rev-parse", "--verify", "--quiet", &tracked])
            .await
            .is_ok()
        {
            return branch.to_owned();
        }
    }
    "HEAD".to_owned()
}

/// Brings a remote branch a worktree starts from (`origin/main`) up to
/// what the remote has now: what was merged since the last fetch is in
/// it. A remote that is slow or not there leaves it as it was, and the
/// worktree starts from that; a local branch is left alone.
async fn refresh(root: &str, base: &str) {
    let Ok(remotes) = command(root, "git", &["remote"]).await else {
        return;
    };
    let Some((remote, name)) = remotes.lines().find_map(|remote| {
        let name = base.strip_prefix(remote)?.strip_prefix('/')?;
        (!name.is_empty()).then_some((remote, name))
    }) else {
        return;
    };
    let tracked = format!("refs/remotes/{base}");
    if command(root, "git", &["rev-parse", "--verify", "--quiet", &tracked])
        .await
        .is_err()
    {
        return;
    }
    let _ = timeout(
        Duration::from_secs(20),
        Command::new("git")
            .current_dir(root)
            .args(["fetch", "--quiet", "--no-tags", "--", remote])
            .arg(format!("+refs/heads/{name}:{tracked}"))
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await;
}

fn diff(path: &str, patch: &str) -> Value {
    let mut hunks = Vec::new();
    let mut additions = 0;
    let mut deletions = 0;
    let mut new = false;
    let mut deleted = false;
    for line in patch.lines() {
        if let Some(rest) = line.strip_prefix("@@ ") {
            let mut fields = rest.split_whitespace();
            let (old, old_count) = hunk_range(fields.next().unwrap_or_default());
            let (new, new_count) = hunk_range(fields.next().unwrap_or_default());
            hunks.push(json!({"oldStart":old,"oldCount":old_count,"newStart":new,"newCount":new_count,"lines":[]}));
        } else if let Some(lines) = hunks
            .last_mut()
            .and_then(|hunk| hunk["lines"].as_array_mut())
        {
            if let Some((prefix, content)) = line.split_at_checked(1) {
                let kind = match prefix {
                    "+" => {
                        additions += 1;
                        "add"
                    }
                    "-" => {
                        deletions += 1;
                        "remove"
                    }
                    " " => "context",
                    _ => continue,
                };
                lines.push(json!({"type":kind,"content":content}));
            }
        } else {
            new |= line.starts_with("new file mode ");
            deleted |= line.starts_with("deleted file mode ");
        }
    }
    json!({"path":path,"hunks":hunks,"isNew":new,"isDeleted":deleted,"additions":additions,"deletions":deletions})
}

/// A checkout's branch (empty when detached) and its uncommitted lines,
/// added and removed, as the changes panel counts them (against HEAD);
/// `None` for a folder that is not one.
pub async fn summary(cwd: &str) -> Option<(String, u64, u64)> {
    if command(cwd, "git", &["rev-parse", "--is-inside-work-tree"])
        .await
        .ok()?
        != "true"
    {
        return None;
    }
    let branch = command(cwd, "git", &["branch", "--show-current"])
        .await
        .unwrap_or_default();
    let (mut added, mut removed) = (0, 0);
    if let Ok(stats) = command(
        cwd,
        "git",
        &["diff", "--no-renames", "--numstat", "HEAD", "--"],
    )
    .await
    {
        for row in stats.lines() {
            let mut fields = row.split('\t');
            // A binary file says "-": no lines.
            added += fields
                .next()
                .and_then(|n| n.parse::<u64>().ok())
                .unwrap_or(0);
            removed += fields
                .next()
                .and_then(|n| n.parse::<u64>().ok())
                .unwrap_or(0);
        }
    }
    Some((branch, added, removed))
}

pub fn handles(kind: &str) -> bool {
    kind.starts_with("checkout_")
        || kind.starts_with("checkout.commits.")
        || matches!(
            kind,
            "branch_suggestions_request"
                | "stash_save_request"
                | "stash_pop_request"
                | "subscribe_checkout_diff_request"
                | "unsubscribe_checkout_diff_request"
        )
}

pub async fn execute(kind: &str, cwd: &str, request: &Value) -> Result<Value, String> {
    let git = |args: &[&str]| {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        async move {
            command(
                cwd,
                "git",
                &args.iter().map(String::as_str).collect::<Vec<_>>(),
            )
            .await
        }
    };
    let field = |key: &str| {
        request[key]
            .as_str()
            .ok_or_else(|| format!("Missing {key}"))
    };
    let mut payload = json!({"cwd":cwd});
    match kind {
        "checkout_status_request" => {
            let valid = git(&["rev-parse", "--is-inside-work-tree"])
                .await
                .as_deref()
                == Ok("true");
            payload["isGit"] = json!(valid);
            if valid {
                payload["currentBranch"] = json!(git(&["branch", "--show-current"]).await?);
                payload["isDirty"] = json!(!git(&["status", "--porcelain"]).await?.is_empty());
                payload["hasRemote"] = json!(!git(&["remote"]).await?.is_empty());
                if let Ok(remote) =
                    git(&["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).await
                {
                    payload["baseRef"] = json!(remote);
                }
                if let Ok(counts) =
                    git(&["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]).await
                {
                    let mut values = counts
                        .split_whitespace()
                        .filter_map(|word| word.parse::<u64>().ok());
                    payload["aheadOfOrigin"] = json!(values.next());
                    payload["behindOfOrigin"] = json!(values.next());
                }
            }
        }
        "checkout_commit_request" => {
            let message = field("message")?;
            if request["addAll"] == true {
                git(&["add", "-A", "--", "."]).await?;
            }
            git(&["commit", "-m", message]).await?;
        }
        "checkout_pull_request" => {
            git(&["pull", "--ff-only"]).await?;
        }
        "checkout_push_request" => {
            git(&["push"]).await?;
        }
        "checkout_switch_branch_request" => {
            git(&["switch", "--", field("branch")?]).await?;
        }
        "stash_save_request" => {
            git(&["stash", "push", "--include-untracked"]).await?;
        }
        "stash_pop_request" => {
            git(&["stash", "pop"]).await?;
        }
        "branch_suggestions_request" => {
            let query = request["query"].as_str().unwrap_or_default();
            payload["branches"] = json!(
                git(&[
                    "for-each-ref",
                    "--format=%(refname:short)",
                    "refs/heads",
                    "refs/remotes"
                ])
                .await?
                .lines()
                .filter(|branch| branch.contains(query))
                .take(200)
                .collect::<Vec<_>>()
            );
        }
        "checkout.commits.list.request" => {
            let rows = git(&["log", "-60", "--format=%H%x00%h%x00%s%x00%an%x00%aI"]).await?;
            payload["commits"] = json!(rows.lines().filter_map(|row|{
                let fields:Vec<_> = row.split('\0').collect();
                (fields.len()==5).then(||json!({"sha":fields[0],"shortSha":fields[1],"subject":fields[2],"authorName":fields[3],"authorDate":fields[4]}))
            }).collect::<Vec<_>>());
        }
        "checkout.commits.file_diff.request" => {
            let sha = field("sha")?;
            if !(7..=64).contains(&sha.len()) || !sha.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err("Invalid commit ID".into());
            }
            let path = field("path")?;
            let patch = capped(
                cwd,
                "git",
                &[
                    "show",
                    "--format=",
                    "--no-ext-diff",
                    "--no-textconv",
                    sha,
                    "--",
                    path,
                ],
                PATCH,
            )
            .await?;
            payload["sha"] = json!(sha);
            payload["path"] = json!(path);
            payload["file"] = match patch {
                Some(patch) => diff(path, &patch),
                None => unshown(path, "too_large", 0, 0),
            };
        }
        "subscribe_checkout_diff_request" => {
            let base = if git(&["rev-parse", "--verify", "HEAD"]).await.is_ok() {
                "HEAD".to_owned()
            } else {
                git(&["hash-object", "-t", "tree", "--stdin"]).await?
            };
            let (files, diff_too_large) = diff_files_against(cwd, &base).await?;
            if diff_too_large {
                payload["diffTooLarge"] = json!(true);
            }
            payload["files"] = json!(files);
            payload["subscriptionId"] = json!(cwd);
        }
        "checkout_pr_status_request" => {
            let result = command(cwd,"gh",&["pr","view","--json","number,url,title,state,isDraft,baseRefName,headRefName,mergeable,reviewDecision"]).await;
            match result {
                Ok(text) => {
                    payload["status"] =
                        serde_json::from_str(&text).map_err(|error| error.to_string())?
                }
                Err(error) if error.contains("no pull requests") => payload["status"] = Value::Null,
                Err(error) => return Err(error),
            }
        }
        "checkout_pr_create_request" => {
            payload["url"] = json!(command(cwd, "gh", &["pr", "create", "--fill"]).await?)
        }
        "checkout_pr_merge_request" => {
            let method = match field("mergeMethod")? {
                "squash" => "--squash",
                "merge" => "--merge",
                "rebase" => "--rebase",
                _ => return Err("Unknown merge method".into()),
            };
            command(cwd, "gh", &["pr", "merge", method]).await?;
            // Record the exact remote PR head SHA confirmed by GitHub rather than local `HEAD`,
            // so an unpushed local commit beyond the merged PR is never mistaken for merged.
            if let Ok(text) =
                command(cwd, "gh", &["pr", "view", "--json", "headRefOid,state"]).await
                && let Ok(parsed) = serde_json::from_str::<Value>(&text)
                && parsed["state"].as_str() == Some("MERGED")
                && let Some(sha) = parsed["headRefOid"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                payload["mergedHeadSha"] = json!(sha);
            }
        }
        // The branch here into its base: where the base is checked out
        // (the project's own folder, usually), merged there; checked
        // out nowhere, moved forward to this branch if it can be.
        "checkout_merge_request" => {
            let branch = git(&["rev-parse", "--abbrev-ref", "HEAD"]).await?;
            let head_sha = git(&["rev-parse", "HEAD"]).await?;
            let base = match request["baseRef"].as_str().filter(|base| !base.is_empty()) {
                Some(base) => base.trim_start_matches("origin/").to_owned(),
                None => git(&["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
                    .await
                    .map(|head| head.trim_start_matches("origin/").to_owned())
                    .map_err(|_| "This branch has no base to merge into".to_owned())?,
            };
            if branch == base || base.starts_with('-') {
                return Err("This branch is its own base".into());
            }
            let listed = git(&["worktree", "list", "--porcelain"]).await?;
            let mut held = None;
            let mut at = None;
            for line in listed.lines() {
                if let Some(path) = line.strip_prefix("worktree ") {
                    at = Some(path.to_owned());
                } else if line.strip_prefix("branch refs/heads/") == Some(base.as_str()) {
                    held = at.take();
                }
            }
            let squash = request["strategy"] == "squash";
            match held {
                Some(place) if squash => {
                    command(&place, "git", &["merge", "--squash", &branch]).await?;
                    command(
                        &place,
                        "git",
                        &["commit", "--no-edit", "-m", &format!("Merge {branch}")],
                    )
                    .await?;
                }
                Some(place) => {
                    command(&place, "git", &["merge", "--no-edit", &branch]).await?;
                }
                None => {
                    git(&["fetch", ".", &format!("{branch}:{base}")]).await.map_err(|error| {
                        format!("{base} has moved on from {branch}: check it out and merge there ({error})")
                    })?;
                }
            }
            payload["baseRef"] = json!(base);
            payload["mergedHeadSha"] = json!(head_sha.trim());
        }
        _ => return Err(format!("Unsupported Git operation: {kind}")),
    }
    Ok(payload)
}

/// Checks a worktree's branch out again where its folder was, for one
/// whose folder went missing: the branch and its commits are in the
/// project's repository still.
pub async fn restore(root: &str, folder: &str, branch: &str) -> Result<(), String> {
    if branch.is_empty() || branch.starts_with('-') {
        return Err("This workspace has no branch on record".into());
    }
    // The repository still lists the folder that is gone.
    command(root, "git", &["worktree", "prune"]).await?;
    command(root, "git", &["worktree", "add", "--", folder, branch])
        .await
        .map(drop)
}

/// The git repository root of `cwd`, or `None` when `cwd` is not inside a git work tree.
pub async fn repo_root(cwd: &str) -> Option<String> {
    let out = command(cwd, "git", &["rev-parse", "--show-toplevel"])
        .await
        .ok()?;
    let trimmed = out.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// The current `HEAD` commit SHA in `cwd`, or `None` on an unborn / non-git directory.
pub async fn head_sha(cwd: &str) -> Option<String> {
    let out = command(cwd, "git", &["rev-parse", "--verify", "HEAD"])
        .await
        .ok()?;
    let trimmed = out.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

#[cfg(test)]
pub(crate) async fn bench_diff_files_against(
    cwd: &str,
    base: &str,
) -> Result<(Vec<Value>, bool), String> {
    diff_files_against(cwd, base).await
}

/// Splits a batched `git diff` stdout into `(header_line -> patch_slice)` chunks.
/// Inside unified diff hunks every content line starts with `' '`, `'+'`, `'-'`, or `'\\'`,
/// so a column-0 `"diff --git "` line is an unambiguous file boundary.
fn split_batched_diff(output: &str) -> std::collections::HashMap<&str, &str> {
    let mut map = std::collections::HashMap::new();
    let mut cur_header: Option<&str> = None;
    let mut cur_start = 0usize;
    let mut offset = 0usize;
    for line in output.split_inclusive('\n') {
        if line.starts_with("diff --git ") {
            if let Some(header) = cur_header {
                map.insert(header, &output[cur_start..offset]);
            }
            cur_header = Some(line.trim_end_matches(['\r', '\n']));
            cur_start = offset;
        }
        offset += line.len();
    }
    if let Some(header) = cur_header {
        map.insert(header, &output[cur_start..]);
    }
    map
}

/// Builds the structured `DiffFile[]` array (tracked changes vs `base` plus
/// untracked files) bounded by `LINES`, `PATCH`, `PATCHES`, and 200 files.
async fn diff_files_against(cwd: &str, base: &str) -> Result<(Vec<Value>, bool), String> {
    let stats = command(
        cwd,
        "git",
        &["diff", "--no-renames", "--numstat", "-z", base, "--"],
    )
    .await?;
    let mut rows: Vec<(String, Option<(u64, u64)>)> = Vec::new();
    let mut diff_too_large = false;
    for row in stats.split('\0').filter(|row| !row.is_empty()) {
        if rows.len() == 200 {
            diff_too_large = true;
            break;
        }
        let mut fields = row.splitn(3, '\t');
        let (Some(added), Some(removed), Some(path)) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        let counts = added.parse::<u64>().ok().zip(removed.parse::<u64>().ok());
        rows.push((path.to_owned(), counts));
    }

    // Fetch all eligible tracked patches in a single batched `git diff` invocation
    // (instead of up to 200 sequential subprocesses), falling back per-file only if
    // the combined output exceeds `PATCHES`.
    let eligible: Vec<&str> = rows
        .iter()
        .filter_map(|(path, counts)| {
            let (added, removed) = (*counts)?;
            (added + removed <= LINES).then_some(path.as_str())
        })
        .collect();
    let batched_output = if !eligible.is_empty() {
        let mut args: Vec<&str> = Vec::with_capacity(eligible.len() + 8);
        args.extend([
            "-c",
            "core.quotepath=false",
            "diff",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            base,
            "--",
        ]);
        args.extend(eligible.iter().copied());
        capped(cwd, "git", &args, PATCHES).await?
    } else {
        None
    };
    let batched_map = batched_output
        .as_deref()
        .map(split_batched_diff)
        .unwrap_or_default();

    let mut files = Vec::with_capacity(rows.len());
    let mut budget = PATCHES;
    for (path, counts) in rows {
        let Some((added, removed)) = counts else {
            files.push(unshown(&path, "binary", 0, 0));
            continue;
        };
        let patch: Option<String> = if added + removed > LINES || budget == 0 {
            None
        } else if batched_output.is_some() {
            let header = format!("diff --git a/{path} b/{path}");
            let quoted = format!("diff --git \"a/{path}\" \"b/{path}\"");
            let found = batched_map
                .get(header.as_str())
                .or_else(|| batched_map.get(quoted.as_str()))
                .copied();
            match found {
                Some(slice) if slice.len() <= PATCH.min(budget) => Some(slice.to_owned()),
                Some(_) => None,
                None => {
                    // Edge case (e.g. path containing quotes/tabs): fetch individually.
                    capped(
                        cwd,
                        "git",
                        &[
                            "diff",
                            "--no-renames",
                            "--no-ext-diff",
                            "--no-textconv",
                            base,
                            "--",
                            &path,
                        ],
                        PATCH.min(budget),
                    )
                    .await?
                }
            }
        } else {
            capped(
                cwd,
                "git",
                &[
                    "diff",
                    "--no-renames",
                    "--no-ext-diff",
                    "--no-textconv",
                    base,
                    "--",
                    &path,
                ],
                PATCH.min(budget),
            )
            .await?
        };
        files.push(match patch {
            Some(patch) => {
                budget = budget.saturating_sub(patch.len());
                diff(&path, &patch)
            }
            None => unshown(&path, "too_large", added, removed),
        });
    }
    for path in command(
        cwd,
        "git",
        &["ls-files", "--others", "--exclude-standard", "-z"],
    )
    .await?
    .split('\0')
    .filter(|path| !path.is_empty())
    {
        if files.len() >= 200 {
            diff_too_large = true;
            break;
        }
        let full = Path::new(cwd).join(path);
        let mut file = diff(path, "new file mode 100644");
        let size = std::fs::symlink_metadata(&full)
            .ok()
            .filter(|meta| meta.is_file())
            .map(|meta| meta.len() as usize);
        match size {
            Some(size) if size < 512_000 && size <= budget => {
                match tokio::fs::read_to_string(full).await {
                    Ok(content) => {
                        budget -= size;
                        let lines: Vec<_> = content
                            .lines()
                            .map(|line| json!({"type":"add","content":line}))
                            .collect();
                        file["additions"] = json!(lines.len());
                        file["hunks"] = json!([{"oldStart":0,"oldCount":0,"newStart":1,"newCount":lines.len(),"lines":lines}]);
                    }
                    Err(_) => file["status"] = json!("binary"),
                }
            }
            Some(_) => file["status"] = json!("too_large"),
            None => {}
        }
        files.push(file);
    }
    Ok((files, diff_too_large))
}

/// Visual diff preview for a delegated worker worktree against its `base_sha`,
/// returning the exact `DiffFile[]` structure consumed by Desktop `DiffFiles`.
pub async fn worker_diff(worker_cwd: &str, base_sha: &str) -> Result<Value, String> {
    if !Path::new(worker_cwd).is_dir() {
        return Err("Worker worktree folder no longer exists".into());
    }
    if base_sha.is_empty() || base_sha.starts_with('-') {
        return Err("Missing worker base commit".into());
    }
    let (files, diff_too_large) = diff_files_against(worker_cwd, base_sha).await?;
    let stat = diff_summary(worker_cwd, Some(base_sha))
        .await
        .unwrap_or_else(|| json!({"additions": 0, "deletions": 0, "files": []}));
    Ok(json!({
        "baseSha": base_sha,
        "diffStat": stat,
        "files": files,
        "diffTooLarge": diff_too_large,
    }))
}

async fn command_env(
    cwd: &str,
    program: &str,
    args: &[&str],
    extra_env: &[(&str, &str)],
) -> Result<String, String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GH_PROMPT_DISABLED", "1")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    let output = timeout(Duration::from_secs(90), cmd.output())
        .await
        .map_err(|_| format!("{program} timed out"))?
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .trim_end_matches('\n')
        .to_owned())
}

/// Builds an anonymous snapshot commit of `root`'s current dirty working tree
/// (tracked edits, staged changes, and non-ignored untracked files) using an
/// isolated temporary `GIT_INDEX_FILE` so `root`'s working tree and `.git/index`
/// are never mutated. Returns `Ok(Some(snapshot_sha))` when dirty changes
/// differ from `head_sha`, or `Ok(None)` when clean.
async fn create_dirty_snapshot_commit(
    root: &str,
    head_sha: &str,
) -> Result<Option<String>, String> {
    let status = command(root, "git", &["status", "--porcelain"]).await?;
    if status.trim().is_empty() {
        return Ok(None);
    }
    let tmp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let idx = tmp.path().join("index");
    let idx_str = idx.to_string_lossy().into_owned();
    let env = [("GIT_INDEX_FILE", idx_str.as_str())];
    command_env(root, "git", &["read-tree", head_sha], &env).await?;
    command_env(root, "git", &["add", "-A", "--", "."], &env).await?;
    let tree_sha = command_env(root, "git", &["write-tree"], &env).await?;
    let head_tree = command(root, "git", &["rev-parse", &format!("{head_sha}^{{tree}}")])
        .await
        .unwrap_or_default();
    if tree_sha.trim().is_empty() || tree_sha.trim() == head_tree.trim() {
        return Ok(None);
    }
    let snapshot_sha = command(
        root,
        "git",
        &[
            "-c",
            "user.name=Aries",
            "-c",
            "user.email=aries@local",
            "-c",
            "commit.gpgsign=false",
            "commit-tree",
            "--no-gpg-sign",
            tree_sha.trim(),
            "-p",
            head_sha,
            "-m",
            "Aries dirty baseline snapshot",
        ],
    )
    .await?;
    let trimmed = snapshot_sha.trim();
    Ok((!trimmed.is_empty()).then(|| trimmed.to_owned()))
}

/// Returns the canonical repository key used to store `worktreeSetup` trust entries.
fn canonical_repo_key(source_root: &str) -> String {
    std::fs::canonicalize(source_root)
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| source_root.to_owned())
}

/// Checks whether `hook` in `<source_root>/aries.json` (or `sophon.json`) has been
/// explicitly trusted in `<home>/config.json` (`orchestration.trustedWorktreeSetup`).
/// Requires an exact match on both canonical repo root and hook command so any edit
/// to `aries.json` after `git pull` must be re-approved before executing.
pub fn is_worktree_setup_trusted(home: &Path, source_root: &str, hook: &str) -> bool {
    let Ok(cfg) = crate::config::read(home) else {
        return false;
    };
    let Some(map) = cfg
        .pointer("/orchestration/trustedWorktreeSetup")
        .and_then(Value::as_object)
    else {
        return false;
    };
    let canonical = canonical_repo_key(source_root);
    map.get(&canonical)
        .or_else(|| map.get(source_root))
        .and_then(Value::as_str)
        .is_some_and(|trusted| trusted.trim() == hook.trim())
}

/// Records explicit user trust for `hook` in `source_root` inside `<home>/config.json`.
#[cfg(test)]
pub fn trust_worktree_setup(home: &Path, source_root: &str, hook: &str) -> std::io::Result<Value> {
    let key = canonical_repo_key(source_root);
    crate::config::update(
        home,
        &json!({
            "orchestration": {
                "trustedWorktreeSetup": {
                    key: hook.trim(),
                }
            }
        }),
    )
}

/// Runs optional `"worktreeSetup"` shell hook configured in `<repoRoot>/aries.json`
/// (with fallback to `sophon.json`) inside the newly created worker worktree ONLY
/// when the exact repo + hook command has been explicitly trusted in `<home>/config.json`.
/// Never fails worktree creation; returns structured `{ ok, skipped?, requiresTrust?, warning?, output? }`.
async fn run_worktree_setup(home: &Path, source_root: &str, worktree_dir: &str) -> Option<Value> {
    let root_path = Path::new(source_root);
    let config_path = if root_path.join("aries.json").is_file() {
        root_path.join("aries.json")
    } else if root_path.join("sophon.json").is_file() {
        root_path.join("sophon.json")
    } else {
        return None;
    };
    let bytes = std::fs::read(&config_path).ok()?;
    let doc: Value = serde_json::from_slice(&bytes).ok()?;
    let hook = doc["worktreeSetup"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    if !is_worktree_setup_trusted(home, source_root, hook) {
        return Some(json!({
            "ok": false,
            "skipped": true,
            "requiresTrust": true,
            "repoRoot": canonical_repo_key(source_root),
            "command": hook,
            "warning": "Skipped untrusted worktreeSetup hook in aries.json — approve this repo's setup command before executing",
        }));
    }
    let output = match timeout(
        Duration::from_secs(60),
        crate::platform::sh(hook)
            .current_dir(worktree_dir)
            .env("ARIES_SOURCE_DIR", source_root)
            .env("ARIES_WORKTREE_DIR", worktree_dir)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    {
        Ok(Ok(out)) => out,
        Ok(Err(err)) => {
            return Some(json!({
                "ok": false,
                "warning": format!("worktreeSetup failed to start: {err}"),
            }));
        }
        Err(_) => {
            return Some(json!({
                "ok": false,
                "warning": "worktreeSetup timed out after 60s",
            }));
        }
    };
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    if output.status.success() {
        let mut res = json!({ "ok": true });
        if !stdout.is_empty() {
            res["output"] = json!(stdout.chars().take(1000).collect::<String>());
        }
        Some(res)
    } else {
        let detail = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("exited with {}", output.status)
        };
        let snippet: String = detail.chars().take(500).collect();
        Some(json!({
            "ok": false,
            "warning": format!("worktreeSetup hook failed: {snippet}"),
        }))
    }
}

/// Creates a dedicated temporary git worktree for a delegated worker starting
/// from `base`, a dirty-tree snapshot (when `base.is_none() && from_dirty` and
/// `source_cwd` has uncommitted changes), or `HEAD` of `source_cwd`.
/// Returns `{ id, path, gitDir, branch, baseSha, repoRoot, fromDirty, setupResult? }`.
pub async fn worktree_for_worker(
    home: &Path,
    source_cwd: &str,
    base: Option<&str>,
    label: &str,
    from_dirty: bool,
) -> Result<Value, String> {
    let root = repo_root(source_cwd)
        .await
        .ok_or("Not a git repository: cannot create an isolated worktree")?;
    let mut used_dirty_snapshot = false;
    let base_ref = match base.map(str::trim).filter(|s| !s.is_empty()) {
        Some(b) => {
            if b.starts_with('-') {
                return Err("Invalid base ref".into());
            }
            command(source_cwd, "git", &["rev-parse", "--verify", b]).await?
        }
        None => {
            let head = head_sha(source_cwd)
                .await
                .ok_or("Repository has no commits yet: cannot create a worktree")?;
            if from_dirty {
                if let Some(snap) = create_dirty_snapshot_commit(&root, &head).await? {
                    used_dirty_snapshot = true;
                    snap
                } else {
                    head
                }
            } else {
                head
            }
        }
    };
    let id = crate::state::id();
    let slug: String = label
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .chars()
        .take(24)
        .collect();
    let branch = if slug.is_empty() {
        format!("aries/worker-{}", &id[..8])
    } else {
        format!("aries/worker-{slug}-{}", &id[..6])
    };
    let parent = home.join("worktrees");
    std::fs::create_dir_all(&parent).map_err(|error| error.to_string())?;
    let target = std::fs::canonicalize(&parent)
        .map_err(|error| error.to_string())?
        .join(&id);
    let result = timeout(
        Duration::from_secs(5 * 60),
        Command::new("git")
            .current_dir(&root)
            .args(["worktree", "add", "-b", &branch, "--"])
            .arg(&target)
            .arg(&base_ref)
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "Creating the worker worktree timed out".to_owned())?
    .map_err(|error| error.to_string())?;
    if !result.status.success() {
        return Err(String::from_utf8_lossy(&result.stderr).trim().into());
    }
    let path_str = target.display().to_string();
    let git_dir = crate::provider::policy::resolve_worktree_git_dir(&path_str);
    let setup_result = run_worktree_setup(home, &root, &path_str).await;
    let mut out = json!({
        "id": id,
        "path": path_str,
        "gitDir": git_dir,
        "branch": branch,
        "baseSha": base_ref,
        "repoRoot": root,
        "fromDirty": used_dirty_snapshot,
    });
    if let Some(setup) = setup_result {
        out["setupResult"] = setup;
    }
    Ok(out)
}

/// Bounded diff summary (`additions`, `deletions`, `files`) of `cwd` relative
/// to `base` (or `HEAD`), including untracked files.
pub async fn diff_summary(cwd: &str, base: Option<&str>) -> Option<Value> {
    if command(cwd, "git", &["rev-parse", "--is-inside-work-tree"])
        .await
        .ok()?
        != "true"
    {
        return None;
    }
    let root = command(cwd, "git", &["rev-parse", "--show-toplevel"])
        .await
        .ok()?;
    let root = root.trim();
    if root.is_empty() {
        return None;
    }
    let target = base.filter(|s| !s.is_empty()).unwrap_or("HEAD");
    let mut additions: u64 = 0;
    let mut deletions: u64 = 0;
    let mut files: Vec<String> = Vec::new();
    let stats = command(
        root,
        "git",
        &["diff", "--no-renames", "--numstat", target, "--"],
    )
    .await
    .ok()?;
    for row in stats.lines() {
        let mut fields = row.splitn(3, '\t');
        let (Some(add), Some(del), Some(path)) = (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        additions += add.parse::<u64>().unwrap_or(0);
        deletions += del.parse::<u64>().unwrap_or(0);
        if files.len() < 100 {
            files.push(path.to_owned());
        }
    }
    let untracked = command(root, "git", &["ls-files", "--others", "--exclude-standard"])
        .await
        .ok()?;
    for path in untracked.lines().filter(|l| !l.is_empty()) {
        if !files.iter().any(|f| f == path) && files.len() < 100 {
            let full = Path::new(root).join(path);
            if let Ok(meta) = std::fs::symlink_metadata(&full)
                && meta.is_file()
                && meta.len() < 512_000
                && let Ok(text) = tokio::fs::read_to_string(&full).await
            {
                additions += text.lines().count() as u64;
            }
            files.push(path.to_owned());
        }
    }
    Some(json!({
        "additions": additions,
        "deletions": deletions,
        "files": files,
    }))
}

/// Compact excerpt of uncommitted changes in `cwd`, bounded to `max_bytes`,
/// used to orient handoffs and cross-model reviews.
pub async fn uncommitted_diff_excerpt(cwd: &str, max_bytes: usize) -> Option<String> {
    if command(cwd, "git", &["rev-parse", "--is-inside-work-tree"])
        .await
        .ok()?
        != "true"
    {
        return None;
    }
    let status = command(cwd, "git", &["status", "--short"]).await.ok()?;
    let stat = command(cwd, "git", &["diff", "--stat", "HEAD", "--"])
        .await
        .unwrap_or_default();
    if status.trim().is_empty() && stat.trim().is_empty() {
        return None;
    }
    let mut out = String::new();
    if !status.trim().is_empty() {
        out.push_str("Status:\n");
        out.push_str(status.trim());
        out.push('\n');
    }
    if !stat.trim().is_empty() {
        out.push_str("\nDiff stat:\n");
        out.push_str(stat.trim());
        out.push('\n');
    }
    if out.len() > max_bytes {
        out.truncate(out.floor_char_boundary(max_bytes));
        out.push_str("\n…");
    }
    Some(out)
}

/// Compact read-only git snapshot (branch, working-tree status, recent commits)
/// used to orient side chats so questions like "how is progress?" can be
/// answered directly from context without spawning exploratory shell commands.
pub async fn workspace_snapshot(cwd: &str, max_bytes: usize) -> Option<String> {
    if command(cwd, "git", &["rev-parse", "--is-inside-work-tree"])
        .await
        .ok()?
        != "true"
    {
        return None;
    }
    let branch = command(cwd, "git", &["rev-parse", "--abbrev-ref", "HEAD"])
        .await
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let status = command(cwd, "git", &["status", "--short"])
        .await
        .unwrap_or_default();
    let log = command(cwd, "git", &["log", "-n", "5", "--oneline", "--decorate"])
        .await
        .unwrap_or_default();
    let mut out = String::new();
    if let Some(b) = branch {
        out.push_str(&format!("Branch: {b}\n"));
    }
    if status.trim().is_empty() {
        out.push_str("Working tree: clean\n");
    } else {
        out.push_str("Working tree:\n");
        out.push_str(status.trim());
        out.push('\n');
    }
    if !log.trim().is_empty() {
        out.push_str("Recent commits:\n");
        out.push_str(log.trim());
        out.push('\n');
    }
    if out.is_empty() {
        return None;
    }
    if out.len() > max_bytes {
        out.truncate(out.floor_char_boundary(max_bytes));
        out.push_str("\n…");
    }
    Some(out)
}

/// Uncommitted review context: always carries an inline preview bounded to
/// `max_bytes`, plus `full_patch` whenever the patch exceeded `max_bytes` so
/// tool-restricted reviewers (e.g. Claude without Bash) can read the full patch
/// from a host-managed artifact file instead of missing truncated hunks.
pub struct ReviewDiff {
    pub inline: String,
    pub full_patch: Option<String>,
    pub total_bytes: usize,
    pub scope: Vec<String>,
    pub patch: Option<ReviewPatch>,
}

#[derive(Clone)]
pub(crate) struct ReviewPatch {
    pub head: String,
    pub patch: String,
}

const REVIEW_CAP: usize = 2 * 1024 * 1024;
const REVIEW_DIFF_ARGS: &[&str] = &[
    "-c",
    "diff.autoRefreshIndex=false",
    "-c",
    "core.fsmonitor=false",
    "--literal-pathspecs",
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--relative",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--full-index",
    "--ignore-submodules=all",
];

pub(crate) async fn review_patch(cwd: &str, paths: &[String]) -> Option<ReviewPatch> {
    if paths.is_empty()
        || paths.len() > 128
        || paths.iter().map(String::len).sum::<usize>() > 12_000
    {
        return None;
    }
    let mut bytes = 0;
    for path in paths {
        validate_relative_git_path(path).ok()?;
        match std::fs::symlink_metadata(Path::new(cwd).join(path)) {
            Ok(info) if info.is_file() => bytes += info.len(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            _ => return None,
        }
        if bytes > 32 * 1024 * 1024 {
            return None;
        }
    }
    let head = head_sha(cwd).await?;
    let mut attrs = vec!["--literal-pathspecs", "check-attr", "-z", "filter", "--"];
    attrs.extend(paths.iter().map(String::as_str));
    let filters = capped(cwd, "git", &attrs, 24_000).await.ok()??;
    if filters
        .split_terminator('\0')
        .skip(2)
        .step_by(3)
        .any(|value| !matches!(value, "unspecified" | "unset"))
    {
        return None;
    }
    let mut args = REVIEW_DIFF_ARGS.to_vec();
    args.extend(["--raw", "-z", "-p", head.as_str(), "--"]);
    args.extend(paths.iter().map(String::as_str));
    let raw = capped(cwd, "git", &args, REVIEW_CAP).await.ok()??;
    let patch = if raw.is_empty() {
        raw
    } else {
        let (files, body) = raw.split_once("\0\0")?;
        let mut rows = files.split('\0');
        while let Some(meta) = rows.next() {
            let name = rows.next()?;
            let mut modes = meta.strip_prefix(':')?.split(' ').take(2);
            if !paths.iter().any(|path| path == name)
                || modes.any(|mode| !matches!(mode, "100644" | "100755" | "000000"))
            {
                return None;
            }
        }
        body.to_owned()
    };
    Some(ReviewPatch { head, patch })
}

impl ReviewPatch {
    pub fn version(&self) -> String {
        use sha2::{Digest, Sha256};
        let hash: String = Sha256::digest(self.patch.as_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        format!("HEAD {} · scoped patch SHA-256 {hash}", self.head)
    }

    pub async fn since(&self, cwd: &str, old: &Self) -> Option<String> {
        if self.head != old.head
            || [self, old].iter().any(|state| {
                state.patch.contains('\u{fffd}') || state.patch.contains("\nBinary files ")
            })
        {
            return None;
        }
        if self.patch == old.patch {
            return Some(String::new());
        }
        let objects = command(
            cwd,
            "git",
            &[
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                "objects",
            ],
        )
        .await
        .ok()?;
        if objects.contains(if cfg!(windows) { ';' } else { ':' }) {
            return None;
        }
        let base = command(cwd, "git", &["rev-parse", &format!("{}:./", old.head)])
            .await
            .ok()?;
        let scratch = tempfile::tempdir().ok()?;
        let work = scratch.path();
        let index = work.join("index");
        let patch = work.join("patch");
        let env = [
            ("GIT_INDEX_FILE", index.to_str()?),
            ("GIT_OBJECT_DIRECTORY", work.to_str()?),
            ("GIT_ALTERNATE_OBJECT_DIRECTORIES", objects.as_str()),
            ("GIT_OPTIONAL_LOCKS", "0"),
            ("GIT_CONFIG_COUNT", "3"),
            ("GIT_CONFIG_KEY_0", "core.hooksPath"),
            ("GIT_CONFIG_VALUE_0", work.to_str()?),
            ("GIT_CONFIG_KEY_1", "core.splitIndex"),
            ("GIT_CONFIG_VALUE_1", "false"),
            ("GIT_CONFIG_KEY_2", "core.fsmonitor"),
            ("GIT_CONFIG_VALUE_2", "false"),
        ];
        let root = repo_root(cwd).await?;
        let mut trees = Vec::with_capacity(2);
        for source in [old, self] {
            command_env(&root, "git", &["read-tree", &base], &env)
                .await
                .ok()?;
            if !source.patch.is_empty() {
                tokio::fs::write(&patch, &source.patch).await.ok()?;
                command_env(
                    &root,
                    "git",
                    &[
                        "apply",
                        "--cached",
                        "--whitespace=nowarn",
                        "--",
                        patch.to_str()?,
                    ],
                    &env,
                )
                .await
                .ok()?;
            }
            trees.push(
                command_env(&root, "git", &["write-tree"], &env)
                    .await
                    .ok()?,
            );
        }
        let mut args = REVIEW_DIFF_ARGS.to_vec();
        args.extend([trees[0].as_str(), trees[1].as_str(), "--"]);
        capped_env(&root, "git", &args, REVIEW_CAP, &env)
            .await
            .ok()?
    }
}

/// Bounded snapshot of uncommitted changes (status, diff stat, and unified diff)
/// preloaded for read-only reviewers so tool-restricted providers (e.g. Claude
/// with Bash disabled) can review changes directly without shell permissions.
pub async fn review_diff_context(cwd: &str, max_bytes: usize) -> Option<ReviewDiff> {
    if command(cwd, "git", &["rev-parse", "--is-inside-work-tree"])
        .await
        .ok()?
        != "true"
    {
        return None;
    }
    let status = capped(
        cwd,
        "git",
        &["-c", "core.fsmonitor=false", "status", "--short", "--", "."],
        24_000,
    )
    .await
    .ok()
    .flatten()
    .unwrap_or_else(|| "Status unavailable or over the review limit.".into());
    let mut args = REVIEW_DIFF_ARGS.to_vec();
    args.extend(["--name-only", "-z", "HEAD", "--", "."]);
    let names = capped(cwd, "git", &args, 12_000)
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
    let mut scope: Vec<String> = names.split_terminator('\0').map(str::to_owned).collect();
    if names.contains('\u{fffd}') || scope.len() > 128 {
        scope.clear();
    }
    let patch = review_patch(cwd, &scope).await;
    if patch.is_none() {
        scope.clear();
    }
    if status.trim().is_empty() && patch.is_none() {
        return None;
    }
    let mut out = String::new();
    if !status.trim().is_empty() {
        out.push_str("Status:\n");
        out.push_str(status.trim());
        out.push('\n');
    }
    if let Some(current) = &patch {
        out.push_str(&format!(
            "\n{}\nDiff:\n{}",
            current.version(),
            current.patch
        ));
    } else {
        out.push_str("\nNo scoped tracked patch (unavailable, filtered, non-regular or over 128 files / 32 MiB of source / 2 MiB of diff). Check files directly.");
    }
    let total_bytes = out.len();
    if total_bytes > max_bytes {
        // Cap the saved full patch at 2 MiB to keep review artifacts bounded on giant lockfiles.
        const MAX_FULL_PATCH: usize = 2 * 1024 * 1024;
        let full = if out.len() > MAX_FULL_PATCH {
            let mut capped = out[..out.floor_char_boundary(MAX_FULL_PATCH)].to_owned();
            capped.push_str("\n…(artifact capped at 2 MiB)");
            capped
        } else {
            out.clone()
        };
        out.truncate(out.floor_char_boundary(max_bytes));
        out.push_str("\n…(truncated)");
        Some(ReviewDiff {
            inline: out,
            full_patch: Some(full),
            total_bytes,
            scope,
            patch,
        })
    } else {
        Some(ReviewDiff {
            inline: out,
            full_patch: None,
            total_bytes,
            scope,
            patch,
        })
    }
}

fn validate_relative_git_path(path: &str) -> Result<&str, String> {
    if path.is_empty() || path.trim().is_empty() || path.starts_with('-') || path.contains('\0') {
        return Err(format!("Invalid file path: {path}"));
    }
    let p = Path::new(path);
    if p.is_absolute()
        || p.components().any(|c| {
            matches!(
                c,
                std::path::Component::ParentDir
                    | std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
            )
        })
    {
        return Err(format!("Path traversal not allowed: {path}"));
    }
    Ok(path)
}

async fn run_git_apply(
    cwd: &str,
    args: &[&str],
    patch: &[u8],
    extra_env: Option<(&str, &str)>,
) -> Result<std::process::Output, String> {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some((k, v)) = extra_env {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn().map_err(|error| error.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        use tokio::io::AsyncWriteExt;
        stdin
            .write_all(patch)
            .await
            .map_err(|error| error.to_string())?;
    }
    timeout(Duration::from_secs(90), child.wait_with_output())
        .await
        .map_err(|_| "Applying worker changes timed out".to_owned())?
        .map_err(|error| error.to_string())
}

/// Compares two untracked filesystem entries strictly by entry type, Unix executable mode,
/// symlink target, or bounded-memory byte-for-byte streaming (never following symlinks or opening FIFOs).
fn untracked_entries_identical(src: &Path, dst: &Path) -> bool {
    use std::io::Read;
    let (Ok(src_meta), Ok(dst_meta)) = (
        std::fs::symlink_metadata(src),
        std::fs::symlink_metadata(dst),
    ) else {
        return false;
    };
    let src_ty = src_meta.file_type();
    let dst_ty = dst_meta.file_type();
    if src_ty.is_symlink() {
        return dst_ty.is_symlink() && std::fs::read_link(src).ok() == std::fs::read_link(dst).ok();
    }
    if !src_ty.is_file() || !dst_ty.is_file() {
        return false;
    }
    if src_meta.len() != dst_meta.len() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if (src_meta.permissions().mode() & 0o111) != (dst_meta.permissions().mode() & 0o111) {
            return false;
        }
    }
    let (Ok(mut f_src), Ok(mut f_dst)) = (std::fs::File::open(src), std::fs::File::open(dst))
    else {
        return false;
    };
    let mut buf_a = [0u8; 64 * 1024];
    let mut buf_b = [0u8; 64 * 1024];
    loop {
        let Ok(n_a) = f_src.read(&mut buf_a) else {
            return false;
        };
        if n_a == 0 {
            let Ok(n_b) = f_dst.read(&mut buf_b[..1]) else {
                return false;
            };
            return n_b == 0;
        }
        if f_dst.read_exact(&mut buf_b[..n_a]).is_err() {
            return false;
        }
        if buf_a[..n_a] != buf_b[..n_a] {
            return false;
        }
    }
}

/// Read-only check verifying whether every edit in `worker_cwd` (relative to `base_sha`)
/// is already present in `target_cwd` (e.g. applied manually via `git apply` or squash-merged
/// into the parent branch). Never mutates either working tree, and conservatively returns
/// `Ok(false)` on any incomplete or failed Git inspection.
pub async fn worktree_changes_already_in_target(
    target_cwd: &str,
    worker_cwd: &str,
    base_sha: &str,
) -> Result<bool, String> {
    if !Path::new(worker_cwd).is_dir() || !Path::new(target_cwd).is_dir() {
        return Ok(false);
    }
    if base_sha.is_empty() || base_sha.starts_with('-') {
        return Ok(false);
    }

    // Resolve repository top-level worktree roots so subdirectory `cwd`s never cause
    // `git apply --check` or untracked path joins to inspect the wrong directory.
    let Ok(worker_root) = command(worker_cwd, "git", &["rev-parse", "--show-toplevel"]).await
    else {
        return Ok(false);
    };
    let Ok(target_root) = command(target_cwd, "git", &["rev-parse", "--show-toplevel"]).await
    else {
        return Ok(false);
    };
    let worker_root = worker_root.trim().to_owned();
    let target_root = target_root.trim().to_owned();
    if worker_root.is_empty() || target_root.is_empty() {
        return Ok(false);
    }

    // 1. Check untracked files in `worker_root`: if inspection fails, never treat as settled.
    let Ok(untracked) = command(
        &worker_root,
        "git",
        &["ls-files", "--others", "--exclude-standard", "-z"],
    )
    .await
    else {
        return Ok(false);
    };
    let mut untracked_paths: Vec<String> = Vec::new();
    for rel in untracked.split('\0').filter(|s| !s.is_empty()) {
        if validate_relative_git_path(rel).is_err() {
            return Ok(false);
        }
        untracked_paths.push(rel.to_owned());
    }
    if !untracked_paths.is_empty() {
        let w_root = worker_root.clone();
        let t_root = target_root.clone();
        let all_match = tokio::task::spawn_blocking(move || {
            untracked_paths.iter().all(|rel| {
                untracked_entries_identical(
                    &Path::new(&w_root).join(rel),
                    &Path::new(&t_root).join(rel),
                )
            })
        })
        .await
        .unwrap_or(false);
        if !all_match {
            return Ok(false);
        }
    }

    // 2. Compute tracked diff (committed + staged/unstaged working-tree edits) relative to `base_sha`.
    //    A diff exceeding the 16 MiB cap (`Ok(None)`) is an incomplete inspection -> return `false`.
    let Some(patch) = capped(
        &worker_root,
        "git",
        &[
            "diff",
            "--binary",
            "--no-ext-diff",
            "--no-textconv",
            base_sha,
            "--",
        ],
        16 * 1024 * 1024,
    )
    .await?
    else {
        return Ok(false);
    };

    if patch.trim().is_empty() {
        // Either empty worktree or every untracked file already matched identically.
        return Ok(true);
    }

    // 3. If the worker's full tracked diff reverse-applies cleanly against `target_root`,
    //    every hunk (committed or uncommitted) is already present in `target_root`.
    let rev_check = run_git_apply(
        &target_root,
        &["apply", "--reverse", "--check", "--whitespace=nowarn", "-"],
        patch.as_bytes(),
        None,
    )
    .await?;
    Ok(rev_check.status.success())
}

/// NEVER mutates `target_cwd` or leaves `<<<<<<<` conflict markers behind.
pub async fn apply_worker_worktree(
    target_cwd: &str,
    worker_cwd: &str,
    base_sha: &str,
    paths: Option<&[String]>,
) -> Result<Value, String> {
    if !Path::new(worker_cwd).is_dir() {
        return Err("Worker worktree folder no longer exists".into());
    }
    if base_sha.is_empty() || base_sha.starts_with('-') {
        return Err("Missing worker base commit".into());
    }
    let selected: Option<Vec<&str>> = match paths {
        Some(list) => {
            if list.is_empty() {
                return Err("No files selected to apply".into());
            }
            let mut valid = Vec::with_capacity(list.len());
            for raw in list {
                let clean = validate_relative_git_path(raw)?;
                if !valid.contains(&clean) {
                    valid.push(clean);
                }
            }
            Some(valid)
        }
        None => None,
    };
    // Snapshot any uncommitted edits onto the throwaway worker branch so
    // `git diff --binary base_sha..HEAD` captures tracked and untracked files alike.
    let dirty = command(worker_cwd, "git", &["status", "--porcelain"]).await?;
    if !dirty.trim().is_empty() {
        command(worker_cwd, "git", &["add", "-A", "--", "."]).await?;
        command(
            worker_cwd,
            "git",
            &[
                "-c",
                "user.name=Aries",
                "-c",
                "user.email=aries@local",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "--no-verify",
                "-m",
                "Aries worker snapshot",
            ],
        )
        .await?;
    }
    let range = format!("{base_sha}..HEAD");
    let mut numstat_args = vec!["diff", "-z", "--no-renames", "--numstat", &range, "--"];
    let mut diff_args = vec![
        "diff",
        "--binary",
        "--no-ext-diff",
        "--no-textconv",
        &range,
        "--",
    ];
    if let Some(ref sel) = selected {
        numstat_args.extend(sel.iter().copied());
        diff_args.extend(sel.iter().copied());
    }
    let mut additions: u64 = 0;
    let mut deletions: u64 = 0;
    let mut files: Vec<String> = Vec::new();
    let mut applied_files: Vec<String> = Vec::new();
    let stats_bytes = command_bytes(worker_cwd, &numstat_args).await?;
    for record in stats_bytes.split(|&b| b == 0).filter(|r| !r.is_empty()) {
        let row = std::str::from_utf8(record)
            .map_err(|_| "Worker diff contains a non-UTF-8 file path".to_owned())?;
        let mut fields = row.splitn(3, '\t');
        let (Some(add), Some(del), Some(path)) = (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        additions += add.parse::<u64>().unwrap_or(0);
        deletions += del.parse::<u64>().unwrap_or(0);
        applied_files.push(path.to_owned());
        if files.len() < 200 {
            files.push(path.to_owned());
        }
    }
    let summary = json!({
        "additions": additions,
        "deletions": deletions,
        "files": files,
        "appliedFiles": applied_files,
    });
    let patch = capped(worker_cwd, "git", &diff_args, 16 * 1024 * 1024)
        .await?
        .ok_or("Worker diff exceeds 16 MiB limit; inspect and merge its branch manually")?;
    if patch.trim().is_empty() {
        return Err("This worker has no changes to apply".into());
    }

    // 1. Pre-flight direct working-tree check (zero mutation; works seamlessly for
    //    both clean repos and dirty-baseline snapshots).
    let direct_check = run_git_apply(
        target_cwd,
        &["apply", "--check", "--whitespace=nowarn", "-"],
        patch.as_bytes(),
        None,
    )
    .await?;
    if direct_check.status.success() {
        let applied = run_git_apply(
            target_cwd,
            &["apply", "--whitespace=nowarn", "-"],
            patch.as_bytes(),
            None,
        )
        .await?;
        if !applied.status.success() {
            let stderr = String::from_utf8_lossy(&applied.stderr).trim().to_owned();
            return Err(if stderr.is_empty() {
                "Could not apply worker patch cleanly".into()
            } else {
                stderr
            });
        }
        return Ok(summary);
    }

    // 2. Direct check failed: verify in an isolated temporary index whether a 3-way
    //    merge applies with ZERO conflicts before ever touching `target_cwd`.
    let direct_err = String::from_utf8_lossy(&direct_check.stderr)
        .trim()
        .to_owned();
    let real_index_raw = command(target_cwd, "git", &["rev-parse", "--git-path", "index"])
        .await
        .map_err(|_| {
            if direct_err.is_empty() {
                "Could not apply worker patch cleanly".to_owned()
            } else {
                direct_err.clone()
            }
        })?;
    let real_index = {
        let p = Path::new(real_index_raw.trim());
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            Path::new(target_cwd).join(p)
        }
    };
    let tmp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let tmp_index = tmp.path().join("index");
    if real_index.is_file() {
        std::fs::copy(&real_index, &tmp_index).map_err(|e| e.to_string())?;
    }
    let tmp_index_str = tmp_index.to_string_lossy().into_owned();
    // `git apply --cached --3way` against a temp copy of the index exits non-zero
    // on ANY merge conflict without touching `target_cwd` or its real `.git/index`.
    let cached_3way = run_git_apply(
        target_cwd,
        &["apply", "--cached", "--3way", "--whitespace=nowarn", "-"],
        patch.as_bytes(),
        Some(("GIT_INDEX_FILE", &tmp_index_str)),
    )
    .await?;
    if !cached_3way.status.success() {
        let stderr = String::from_utf8_lossy(&cached_3way.stderr)
            .trim()
            .to_owned();
        let detail = if !stderr.is_empty() {
            stderr
        } else if !direct_err.is_empty() {
            direct_err
        } else {
            "Patch conflicts with current workspace changes".to_owned()
        };
        return Err(format!(
            "Could not apply worker changes cleanly (workspace left untouched): {detail}"
        ));
    }
    // Also verify the working tree matches the index for the target files without writing.
    let wt_check_3way = run_git_apply(
        target_cwd,
        &["apply", "--check", "--3way", "--whitespace=nowarn", "-"],
        patch.as_bytes(),
        None,
    )
    .await?;
    let wt_check_err = String::from_utf8_lossy(&wt_check_3way.stderr)
        .trim()
        .to_owned();
    if !wt_check_3way.status.success() || wt_check_err.contains("with conflicts") {
        let detail = if !wt_check_err.is_empty() {
            wt_check_err
        } else if !direct_err.is_empty() {
            direct_err
        } else {
            "Patch conflicts with uncommitted changes in workspace".to_owned()
        };
        return Err(format!(
            "Could not apply worker changes cleanly (workspace left untouched): {detail}"
        ));
    }
    let applied = run_git_apply(
        target_cwd,
        &["apply", "--3way", "--whitespace=nowarn", "-"],
        patch.as_bytes(),
        None,
    )
    .await?;
    if !applied.status.success() {
        let stderr = String::from_utf8_lossy(&applied.stderr).trim().to_owned();
        return Err(if stderr.is_empty() {
            "Could not apply worker patch cleanly".into()
        } else {
            stderr
        });
    }
    Ok(summary)
}

/// Safely removes a worker worktree directory. Unless `force` is true, any
/// uncommitted files are committed onto the worker's branch first so work is
/// never silently lost. Returns `Ok(true)` when a backup commit was written.
pub async fn remove_worker_worktree(
    root: &str,
    worker_cwd: &str,
    force: bool,
) -> Result<bool, String> {
    if !Path::new(worker_cwd).is_dir() {
        let _ = command(root, "git", &["worktree", "prune"]).await;
        return Ok(false);
    }
    let mut saved_backup = false;
    if !force
        && let Ok(dirty) = command(worker_cwd, "git", &["status", "--porcelain"]).await
        && !dirty.trim().is_empty()
    {
        let _ = command(worker_cwd, "git", &["add", "-A", "--", "."]).await;
        if command(
            worker_cwd,
            "git",
            &[
                "-c",
                "user.name=Aries",
                "-c",
                "user.email=aries@local",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "--no-verify",
                "-m",
                "Aries backup before cleanup",
            ],
        )
        .await
        .is_ok()
        {
            saved_backup = true;
        }
    }
    command(root, "git", &["worktree", "remove", "--force", worker_cwd]).await?;
    Ok(saved_backup)
}

/// Lists ALL relative paths changed in `worker_cwd` relative to `base_sha`
/// (committed commits, staged/unstaged edits, and untracked files), without
/// the 200-file preview cap.
pub async fn worker_changed_files(worker_cwd: &str, base_sha: &str) -> Result<Vec<String>, String> {
    if !Path::new(worker_cwd).is_dir() {
        return Err("Worker worktree folder no longer exists".into());
    }
    if base_sha.is_empty() || base_sha.starts_with('-') {
        return Err("Missing worker base commit".into());
    }
    let mut files: Vec<String> = Vec::new();
    let tracked = command_bytes(
        worker_cwd,
        &["diff", "-z", "--no-renames", "--name-only", base_sha, "--"],
    )
    .await?;
    for entry in tracked.split(|&b| b == 0).filter(|e| !e.is_empty()) {
        let path = std::str::from_utf8(entry)
            .map_err(|_| "Worker worktree contains a non-UTF-8 tracked path".to_owned())?;
        files.push(path.to_owned());
    }
    let untracked = command_bytes(
        worker_cwd,
        &["ls-files", "-z", "--others", "--exclude-standard"],
    )
    .await?;
    for entry in untracked.split(|&b| b == 0).filter(|e| !e.is_empty()) {
        let path = std::str::from_utf8(entry)
            .map_err(|_| "Worker worktree contains a non-UTF-8 untracked path".to_owned())?;
        files.push(path.to_owned());
    }
    files.sort();
    files.dedup();
    Ok(files)
}

/// Returns `true` when `branch` has any commits or changes relative to
/// `base_sha` (or conservatively `true` if `base_sha` is missing or git cannot
/// verify equality), so unapplied committed work is never silently dropped.
pub async fn branch_has_changes_since(root: &str, branch: &str, base_sha: Option<&str>) -> bool {
    let trimmed = branch.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return false;
    }
    let branch_ref = format!("refs/heads/{trimmed}");
    let branch_sha = match command(
        root,
        "git",
        &["rev-parse", "--verify", "--quiet", &branch_ref],
    )
    .await
    {
        Ok(sha) => sha,
        Err(_) => {
            // Fail CLOSED if `root` is not a valid git repository, git cannot be executed,
            // or the ref lookup fails / emits any warning (e.g., damaged/unreadable ref).
            // Only return `false` when `git for-each-ref` exits 0 with completely empty
            // stdout AND stderr, confirming `branch_ref` is genuinely absent.
            let Ok(output) = command_output(
                root,
                "git",
                &["for-each-ref", "--format=%(objectname)", &branch_ref],
            )
            .await
            else {
                return true;
            };
            if !output.status.success() {
                return true;
            }
            let stdout_empty = String::from_utf8_lossy(&output.stdout).trim().is_empty();
            let stderr_empty = String::from_utf8_lossy(&output.stderr).trim().is_empty();
            return !(stdout_empty && stderr_empty);
        }
    };
    let Some(base) = base_sha
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with('-'))
    else {
        return true;
    };
    let Ok(base_resolved) = command(root, "git", &["rev-parse", "--verify", "--quiet", base]).await
    else {
        return true;
    };
    branch_sha.trim() != base_resolved.trim()
}

/// Deletes a temporary Aries worker branch (`aries/worker-*`) from `root`.
/// Refuses to delete any branch outside the `aries/worker-` prefix.
pub async fn delete_worker_branch(root: &str, branch: &str) -> Result<(), String> {
    let trimmed = branch.trim();
    if !trimmed.starts_with("aries/worker-") || trimmed.starts_with('-') {
        return Ok(());
    }
    let _ = command(root, "git", &["worktree", "prune"]).await;
    match command(root, "git", &["branch", "-D", "--", trimmed]).await {
        Ok(_) => Ok(()),
        Err(err) if err.contains("not found") => Ok(()),
        Err(err) => Err(err),
    }
}

/// Returns `true` iff `dir` resolves strictly inside `<home>/worktrees/`.
/// Never allows `<home>/worktrees` itself, relative/parent traversal, or user repos.
pub fn is_managed_worktree_path(home: &Path, dir: &str) -> bool {
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return false;
    }
    let candidate = Path::new(trimmed);
    if !candidate.is_absolute()
        || candidate
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return false;
    }
    let root = home.join("worktrees");
    let canon_root = std::fs::canonicalize(&root).unwrap_or(root);
    let canon_dir = std::fs::canonicalize(candidate).unwrap_or_else(|_| {
        candidate
            .parent()
            .and_then(|p| std::fs::canonicalize(p).ok())
            .and_then(|p| candidate.file_name().map(|name| p.join(name)))
            .unwrap_or_else(|| candidate.to_path_buf())
    });
    canon_dir != canon_root && canon_dir.starts_with(&canon_root)
}

/// Returns `Ok(true)` when `cwd` is a git worktree with no staged, unstaged, or untracked files.
pub async fn is_worktree_clean(cwd: &str) -> Result<bool, String> {
    if !Path::new(cwd).is_dir() {
        return Ok(true);
    }
    let out = command(cwd, "git", &["status", "--porcelain"]).await?;
    Ok(out.trim().is_empty())
}

/// Returns `true` when `worktree_cwd`'s `HEAD` is an ancestor of its base branch
/// (or default main/master/origin/HEAD) in `root`, so deleting the checkout never
/// abandons unmerged commits.
pub async fn is_branch_merged(root: &str, worktree_cwd: &str, base_branch: Option<&str>) -> bool {
    let Some(head) = head_sha(worktree_cwd).await else {
        return false;
    };
    let check_root = if Path::new(root).is_dir() {
        root
    } else {
        worktree_cwd
    };
    let mut candidates: Vec<String> = Vec::new();
    if let Some(base) = base_branch
        .map(str::trim)
        .filter(|b| !b.is_empty() && !b.starts_with('-'))
    {
        let short = base.trim_start_matches("origin/");
        candidates.push(base.to_owned());
        if short != base {
            candidates.push(short.to_owned());
        } else {
            candidates.push(format!("origin/{short}"));
        }
    }
    if let Ok(sym) = command(
        check_root,
        "git",
        &["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    )
    .await
    {
        let s = sym.trim();
        if !s.is_empty() {
            candidates.push(s.to_owned());
            if let Some(short) = s.strip_prefix("refs/remotes/origin/") {
                candidates.push(short.to_owned());
            }
        }
    }
    for fallback in ["main", "master", "origin/main", "origin/master"] {
        candidates.push(fallback.to_owned());
    }
    let mut seen = std::collections::HashSet::new();
    for target in candidates {
        if !seen.insert(target.clone()) {
            continue;
        }
        let Ok(status) = timeout(
            Duration::from_secs(15),
            Command::new("git")
                .args(["merge-base", "--is-ancestor", &head, &target])
                .current_dir(check_root)
                .env("GIT_TERMINAL_PROMPT", "0")
                .env("GIT_OPTIONAL_LOCKS", "0")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .status(),
        )
        .await
        else {
            continue;
        };
        if let Ok(s) = status
            && s.success()
        {
            return true;
        }
    }
    false
}

const MAX_DIGEST_CONTENT_HASH_FILES: usize = 200;
const MAX_DIGEST_CONTENT_HASH_BYTES: u64 = 65_536;

fn hash_file_metadata(hasher: &mut sha2::Sha256, full: &Path, content_hashed: &mut usize) {
    use sha2::Digest;
    match std::fs::symlink_metadata(full) {
        Ok(meta) => {
            let file_type = meta.file_type();
            let type_tag: u8 = if file_type.is_symlink() {
                2
            } else if file_type.is_dir() {
                1
            } else if file_type.is_file() {
                0
            } else {
                3
            };
            hasher.update([type_tag]);
            hasher.update(meta.len().to_le_bytes());
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                hasher.update(meta.permissions().mode().to_le_bytes());
            }
            #[cfg(not(unix))]
            {
                hasher.update([u8::from(meta.permissions().readonly())]);
            }
            if let Ok(modified) = meta.modified() {
                match modified.duration_since(std::time::UNIX_EPOCH) {
                    Ok(dur) => {
                        hasher.update([1u8]);
                        hasher.update(dur.as_nanos().to_le_bytes());
                    }
                    Err(err) => {
                        hasher.update([2u8]);
                        hasher.update(err.duration().as_nanos().to_le_bytes());
                    }
                }
            } else {
                hasher.update([0u8]);
            }
            if file_type.is_symlink() {
                if let Ok(target) = std::fs::read_link(full) {
                    hasher.update([1u8]);
                    hasher.update(target.as_os_str().as_encoded_bytes());
                    hasher.update([0u8]);
                } else {
                    hasher.update([0u8]);
                }
            } else if file_type.is_file()
                && meta.len() <= MAX_DIGEST_CONTENT_HASH_BYTES
                && *content_hashed < MAX_DIGEST_CONTENT_HASH_FILES
            {
                *content_hashed += 1;
                if let Ok(bytes) = std::fs::read(full) {
                    hasher.update([1u8]);
                    hasher.update(sha2::Sha256::digest(&bytes));
                } else {
                    hasher.update([0u8]);
                }
            }
        }
        Err(_) => {
            hasher.update([0xFF]);
        }
    }
}

pub async fn diff_digest(cwd: &str) -> Result<Vec<u8>, String> {
    use sha2::{Digest, Sha256};
    let head = command(cwd, "git", &["rev-parse", "--verify", "HEAD"])
        .await
        .unwrap_or_default();
    let status = command_bytes(cwd, &["status", "--porcelain=v1", "-uall", "-z"]).await?;
    let mut hasher = Sha256::new();
    hasher.update(head.as_bytes());
    hasher.update([0u8]);
    hasher.update(&status);
    hasher.update([0u8]);
    if !status.is_empty() {
        let (cached, unstaged, root) = tokio::join!(
            command_bytes(cwd, &["diff", "--cached", "--raw", "-z"]),
            command_bytes(cwd, &["diff", "--raw", "-z"]),
            repo_root(cwd),
        );
        hasher.update(cached.unwrap_or_default());
        hasher.update([0u8]);
        hasher.update(unstaged.unwrap_or_default());
        hasher.update([0u8]);
        let root_buf = root
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(cwd));
        let status_clone = status;
        let file_digest = tokio::task::spawn_blocking(move || {
            let mut fhasher = Sha256::new();
            let mut entries = status_clone.split(|&b| b == 0);
            let mut content_hashed = 0usize;
            while let Some(entry) = entries.next() {
                if entry.len() < 4 {
                    continue;
                }
                let x = entry[0];
                let y = entry[1];
                let rel = &entry[3..];
                if matches!(x, b'R' | b'C') || matches!(y, b'R' | b'C') {
                    let _ = entries.next();
                }
                let Ok(rel_str) = std::str::from_utf8(rel) else {
                    continue;
                };
                fhasher.update(entry);
                fhasher.update([0u8]);
                let full = root_buf.join(rel_str);
                hash_file_metadata(&mut fhasher, &full, &mut content_hashed);
            }
            fhasher.finalize().to_vec()
        })
        .await
        .map_err(|error| error.to_string())?;
        hasher.update(&file_digest);
    }
    Ok(hasher.finalize().to_vec())
}

pub async fn remove_archived_workspace_worktree(
    home: &Path,
    root: &str,
    worktree_dir: &str,
) -> Result<(), String> {
    if !is_managed_worktree_path(home, worktree_dir) {
        return Err("Refusing to remove unmanaged directory outside Aries worktrees".into());
    }
    if !Path::new(worktree_dir).is_dir() {
        if Path::new(root).is_dir() {
            let _ = command(root, "git", &["worktree", "prune"]).await;
        }
        return Ok(());
    }
    if !is_worktree_clean(worktree_dir).await? {
        return Err("Worktree has uncommitted changes".into());
    }
    if Path::new(root).is_dir() {
        match command(root, "git", &["worktree", "remove", "--", worktree_dir]).await {
            Ok(_) => {
                let _ = command(root, "git", &["worktree", "prune"]).await;
                return Ok(());
            }
            Err(err) => {
                if err.contains("is not a working tree") {
                    let target = PathBuf::from(worktree_dir);
                    tokio::task::spawn_blocking(move || std::fs::remove_dir_all(target))
                        .await
                        .map_err(|e| e.to_string())?
                        .map_err(|e| e.to_string())?;
                    let _ = command(root, "git", &["worktree", "prune"]).await;
                    return Ok(());
                }
                return Err(err);
            }
        }
    }
    let target = PathBuf::from(worktree_dir);
    tokio::task::spawn_blocking(move || std::fs::remove_dir_all(target))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// Computes approximate disk usage of `path` in bytes without following symlinks.
pub fn dir_size_bytes(path: &Path) -> u64 {
    const MAX_ENTRIES: usize = 200_000;
    let mut total: u64 = 0;
    let mut visited: usize = 0;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            if visited > MAX_ENTRIES {
                return total;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(entry.path());
            } else {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

#[cfg(test)]
mod tests {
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
        let hook_cmd =
            r#"printf '%s|%s' "$ARIES_SOURCE_DIR" "$ARIES_WORKTREE_DIR" > .setup-marker"#;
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
}
