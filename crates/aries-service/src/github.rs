mod exec;
mod parse;

use exec::{Runner, SystemRunner, gh, gh_json, repo_of_folder, strings};
use futures_util::future::{join_all, join3};
use parse::{
    check_json, clamp_limit, discussion, field_arr, field_i64, field_str, login, names,
    positive_int, shows, truncate_patch, valid_folder, valid_repo,
};
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use tokio::sync::Semaphore;

const REPO_CONCURRENCY: usize = 6;
pub(crate) const SETTLE_WAITS_MS: [u64; 5] = [600, 1000, 1500, 2000, 3000];
const VIEW_FIELDS: &str = "number,title,state,isDraft,author,body,url,headRefName,baseRefName,updatedAt,createdAt,additions,deletions,changedFiles,mergeable,reviewDecision,labels,assignees,comments,reviews";

async fn view<R: Runner>(runner: &R, repo: &str, number: u64) -> Result<Value, String> {
    let num = number.to_string();
    let args = strings(&["pr", "view", &num, "--repo", repo, "--json", VIEW_FIELDS]);
    let v = gh_json(runner, &args).await?;
    let assignees: Vec<String> = field_arr(&v, "assignees")
        .iter()
        .map(|assignee| field_str(assignee, "login"))
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect();
    Ok(json!({
        "number": field_i64(&v, "number"),
        "title": field_str(&v, "title"),
        "state": field_str(&v, "state"),
        "draft": v["isDraft"] == Value::Bool(true),
        "author": login(&v),
        "body": field_str(&v, "body"),
        "url": field_str(&v, "url"),
        "head": field_str(&v, "headRefName"),
        "base": field_str(&v, "baseRefName"),
        "updatedAt": field_str(&v, "updatedAt"),
        "additions": field_i64(&v, "additions"),
        "deletions": field_i64(&v, "deletions"),
        "changedFiles": field_i64(&v, "changedFiles"),
        "mergeable": field_str(&v, "mergeable"),
        "reviewDecision": field_str(&v, "reviewDecision"),
        "labels": names(field_arr(&v, "labels")),
        "createdAt": field_str(&v, "createdAt"),
        "assignees": assignees,
        "comments": discussion(&v),
    }))
}

async fn settled_view<R: Runner>(
    runner: &R,
    repo: &str,
    number: u64,
    action: &str,
) -> Result<Value, String> {
    let mut current = view(runner, repo, number).await?;
    for wait in SETTLE_WAITS_MS {
        if shows(action, &current) {
            break;
        }
        runner.sleep(wait).await;
        current = view(runner, repo, number).await?;
    }
    Ok(current)
}

async fn run_inbox<R: Runner>(request: &Value, runner: &R) -> Result<Value, String> {
    let state = match request["state"].as_str().unwrap_or("open") {
        "merged" => "merged",
        "closed" => "closed",
        _ => "open",
    };
    let limit = clamp_limit(&request["limit"]).to_string();
    let mut args = strings(&[
        "search",
        "prs",
        "--involves",
        "@me",
        "--sort",
        "updated",
        "--limit",
        &limit,
        "--json",
        "number,title,repository,updatedAt,createdAt,isDraft,author,url,labels",
    ]);
    match state {
        "merged" => args.push("--merged".to_owned()),
        "closed" => args.extend(strings(&["--state", "closed", "--", "-is:merged"])),
        _ => args.extend(strings(&["--state", "open"])),
    }
    let open = state != "merged" && state != "closed";
    let roots: Vec<String> = request["roots"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|root| valid_folder(root))
        .map(str::to_owned)
        .collect();
    let involved_fut = gh_json(runner, &args);
    let asking_fut = async {
        if !open {
            return Value::Array(Vec::new());
        }
        let ask_args = strings(&[
            "search",
            "prs",
            "--state",
            "open",
            "--review-requested",
            "@me",
            "--limit",
            "60",
            "--json",
            "number,repository",
        ]);
        gh_json(runner, &ask_args)
            .await
            .unwrap_or_else(|_| Value::Array(Vec::new()))
    };
    let sem = Semaphore::new(REPO_CONCURRENCY);
    let repos_fut = join_all(roots.iter().map(|root| {
        let sem = &sem;
        async move {
            let _permit = sem.acquire().await.ok()?;
            repo_of_folder(runner, root).await
        }
    }));
    let (involved, asked, repos) = join3(involved_fut, asking_fut, repos_fut).await;
    let involved = involved?;
    let asked_keys: HashSet<String> = asked
        .as_array()
        .into_iter()
        .flatten()
        .map(|pr| {
            format!(
                "{}#{}",
                field_str(&pr["repository"], "nameWithOwner"),
                field_i64(pr, "number")
            )
        })
        .collect();
    let items: Vec<Value> = involved
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|pr| {
            let repo = field_str(&pr["repository"], "nameWithOwner");
            let number = field_i64(pr, "number");
            if repo.is_empty() || number == 0 {
                return None;
            }
            Some(json!({
                "repo": repo,
                "number": number,
                "title": field_str(pr, "title"),
                "url": field_str(pr, "url"),
                "draft": pr["isDraft"] == Value::Bool(true),
                "author": login(pr),
                "updatedAt": field_str(pr, "updatedAt"),
                "createdAt": field_str(pr, "createdAt"),
                "state": state,
                "labels": names(field_arr(pr, "labels")),
                "reviewRequested": asked_keys.contains(&format!("{repo}#{number}")),
            }))
        })
        .collect();
    let mut local = Map::new();
    for (root, repo) in roots.into_iter().zip(repos) {
        if let Some(repo) = repo {
            local.entry(repo).or_insert_with(|| json!(root));
        }
    }
    Ok(json!({ "items": items, "local": local }))
}

async fn run_repo<R: Runner>(request: &Value, runner: &R) -> Result<Value, String> {
    let root = request["root"]
        .as_str()
        .filter(|path| valid_folder(path))
        .ok_or("Not a folder")?;
    let repo = repo_of_folder(runner, root)
        .await
        .ok_or("This folder has no GitHub remote")?;
    let state = request["state"]
        .as_str()
        .filter(|s| matches!(*s, "open" | "closed" | "merged" | "all"))
        .unwrap_or("open");
    let limit = clamp_limit(&request["limit"]).to_string();
    let mine = request["mine"] == Value::Bool(true);
    let mut args = strings(&["pr", "list", "--repo", &repo, "--state", state]);
    if mine {
        args.extend(strings(&["--author", "@me"]));
    }
    if state == "closed" {
        args.extend(strings(&["--search", "-is:merged"]));
    }
    args.extend(strings(&[
        "--limit",
        &limit,
        "--json",
        "number,title,state,updatedAt,createdAt,isDraft,author,url,labels",
    ]));
    let list = gh_json(runner, &args).await?;
    let mut items: Vec<Value> = list
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|pr| {
            let number = field_i64(pr, "number");
            if number == 0 {
                return None;
            }
            Some(json!({
                "repo": repo,
                "number": number,
                "title": field_str(pr, "title"),
                "url": field_str(pr, "url"),
                "draft": pr["isDraft"] == Value::Bool(true),
                "author": login(pr),
                "updatedAt": field_str(pr, "updatedAt"),
                "createdAt": field_str(pr, "createdAt"),
                "state": field_str(pr, "state").to_ascii_lowercase(),
                "labels": names(field_arr(pr, "labels")),
                "reviewRequested": false,
            }))
        })
        .collect();
    items.sort_by(|a, b| field_str(b, "updatedAt").cmp(field_str(a, "updatedAt")));
    let mut out = json!({
        "items": items,
        "local": { repo: root },
    });
    if mine {
        out["mine"] = json!(true);
    }
    Ok(out)
}

async fn run_diff<R: Runner>(
    request: &Value,
    runner: &R,
    repo: &str,
    number: u64,
) -> Result<Value, String> {
    let num = number.to_string();
    let raw = gh(runner, &strings(&["pr", "diff", &num, "--repo", repo])).await?;
    let (patch, truncated) = truncate_patch(raw);
    let files = crate::git::parse_patch(&patch);
    let mut out = json!({
        "files": files,
        "truncated": truncated,
    });
    if request["includePatch"] == Value::Bool(true) {
        out["patch"] = json!(patch);
    }
    Ok(out)
}

async fn run_checks<R: Runner>(runner: &R, repo: &str, number: u64) -> Result<Value, String> {
    let num = number.to_string();
    let v = gh_json(
        runner,
        &strings(&[
            "pr",
            "view",
            &num,
            "--repo",
            repo,
            "--json",
            "statusCheckRollup",
        ]),
    )
    .await?;
    let checks: Vec<Value> = field_arr(&v, "statusCheckRollup")
        .iter()
        .map(check_json)
        .collect();
    Ok(json!({ "checks": checks }))
}

async fn run_act<R: Runner>(
    request: &Value,
    runner: &R,
    repo: &str,
    number: u64,
) -> Result<Value, String> {
    let action = request["action"].as_str().unwrap_or_default();
    let num = number.to_string();
    let args = match action {
        "merge" => strings(&["pr", "merge", &num, "--repo", repo, "--merge"]),
        "squash" => strings(&["pr", "merge", &num, "--repo", repo, "--squash"]),
        "rebase" => strings(&["pr", "merge", &num, "--repo", repo, "--rebase"]),
        "draft" => strings(&["pr", "ready", &num, "--repo", repo, "--undo"]),
        "ready" => strings(&["pr", "ready", &num, "--repo", repo]),
        "close" => strings(&["pr", "close", &num, "--repo", repo]),
        "reopen" => strings(&["pr", "reopen", &num, "--repo", repo]),
        _ => return Err("Unknown action".to_owned()),
    };
    gh(runner, &args).await?;
    settled_view(runner, repo, number, action).await
}

async fn run_comment<R: Runner>(
    request: &Value,
    runner: &R,
    repo: &str,
    number: u64,
) -> Result<Value, String> {
    let body = request["body"]
        .as_str()
        .filter(|text| !text.trim().is_empty())
        .ok_or("An empty comment")?;
    let num = number.to_string();
    gh(
        runner,
        &strings(&["pr", "comment", &num, "--repo", repo, "--body", body]),
    )
    .await?;
    view(runner, repo, number).await
}

pub(crate) async fn run_with<R: Runner>(request: &Value, runner: &R) -> Result<Value, String> {
    let op = request["op"].as_str().unwrap_or_default();
    match op {
        "inbox" => return run_inbox(request, runner).await,
        "repo" => return run_repo(request, runner).await,
        "view" | "diff" | "checks" | "act" | "comment" => {}
        _ => return Err("Unknown GitHub operation".to_owned()),
    }
    let repo = request["repo"]
        .as_str()
        .filter(|name| valid_repo(name))
        .ok_or("Not a repository")?;
    let number = positive_int(&request["number"]).ok_or("Not a pull request")?;
    match op {
        "view" => view(runner, repo, number).await,
        "diff" => run_diff(request, runner, repo, number).await,
        "checks" => run_checks(runner, repo, number).await,
        "act" => run_act(request, runner, repo, number).await,
        "comment" => run_comment(request, runner, repo, number).await,
        _ => Err("Unknown GitHub operation".to_owned()),
    }
}

pub(crate) async fn run(request: &Value) -> Result<Value, String> {
    run_with(request, &SystemRunner).await
}

#[cfg(test)]
mod tests;
