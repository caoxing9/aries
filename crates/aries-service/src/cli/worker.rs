use super::read_cli_prompt;
use crate::client::request;
use serde_json::{Value, json};
use std::{env, path::Path};

pub(super) async fn cli_worker(home: &Path, args: &[String]) -> Result<(), crate::Error> {
    let mut as_json = false;
    let mut full = false;
    let mut force = false;
    let mut overwrite = false;
    let mut remove_worktree = true;
    let mut prompt_file: Option<String> = None;
    let mut parent: Option<String> = None;
    let mut group: Option<String> = None;
    let mut wait_all = true;
    let mut timeout_secs: Option<u64> = None;
    let mut delivery_mode: Option<String> = None;
    let mut notify_parent = None;
    let mut tail: Option<u64> = None;
    let mut offset: Option<u64> = None;
    let mut path_arg: Option<String> = None;
    let mut paths_arg: Vec<String> = Vec::new();
    let mut words: Vec<&str> = Vec::new();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--help" | "-h" => {
                println!(
                    "Usage:\n  aries worker status [WORKER_ID...]\n  aries worker wait [WORKER_ID...] [--group GROUP] [--any] [--timeout SECS] [--json]\n  aries worker send WORKER_ID [--mode queue|steer|interrupt] [--notify|--no-notify] [--prompt-file FILE] [TEXT...]\n  aries worker read WORKER_ID [--tail N] [--offset N] [--full]\n  aries worker diff WORKER_ID [--json]\n  aries worker artifacts WORKER_ID [--path REL_PATH] [--json]\n  aries worker apply WORKER_ID [--keep-worktree] [--path REL_PATH]... [--overwrite] [--json]\n  aries worker cleanup WORKER_ID [--force] [--json]\n  aries worker cancel WORKER_ID"
                );
                return Ok(());
            }
            "--home" => {
                rest.next();
            }
            "--json" => as_json = true,
            "--full" => full = true,
            "--force" => force = true,
            "--overwrite" => overwrite = true,
            "--remove-worktree" => remove_worktree = true,
            "--keep-worktree" => remove_worktree = false,
            "--any" => wait_all = false,
            "--group" => group = Some(rest.next().ok_or("--group needs a value")?.clone()),
            "--timeout" => {
                timeout_secs = Some(
                    rest.next()
                        .ok_or("--timeout needs a number")?
                        .parse::<u64>()
                        .map_err(|_| "--timeout must be a positive integer")?,
                );
            }
            "--mode" => delivery_mode = Some(rest.next().ok_or("--mode needs a value")?.clone()),
            "--no-notify" => notify_parent = Some(false),
            "--notify" => notify_parent = Some(true),
            "--prompt-file" => {
                prompt_file = Some(rest.next().ok_or("--prompt-file needs a value")?.clone())
            }
            "--parent" => parent = Some(rest.next().ok_or("--parent needs a value")?.clone()),
            "--path" => {
                let p = rest.next().ok_or("--path needs a value")?.clone();
                if path_arg.is_none() {
                    path_arg = Some(p.clone());
                }
                paths_arg.push(p);
            }
            "--tail" => {
                tail = Some(
                    rest.next()
                        .ok_or("--tail needs a number")?
                        .parse::<u64>()
                        .map_err(|_| "--tail must be a positive integer")?,
                );
            }
            "--offset" => {
                offset = Some(
                    rest.next()
                        .ok_or("--offset needs a number")?
                        .parse::<u64>()
                        .map_err(|_| "--offset must be a non-negative integer")?,
                );
            }
            _ => words.push(arg.as_str()),
        }
    }
    let token = env::var("ARIES_AGENT_TOKEN").ok();
    match words.as_slice() {
        ["list" | "status", ids @ ..] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.list.request",
                    "token": token,
                    "parentAgentId": parent,
                    "workerIds": if ids.is_empty() { Value::Null } else { json!(ids) },
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else if let Some(summary) = answer["summary"].as_array() {
                for w in summary {
                    let wait_note = w
                        .pointer("/waitingOnHuman/tools")
                        .and_then(Value::as_array)
                        .map(|t| {
                            let names: Vec<&str> = t.iter().filter_map(Value::as_str).collect();
                            format!(" [waiting_human: {}]", names.join(", "))
                        })
                        .unwrap_or_default();
                    let fail_note = w
                        .pointer("/lastFailure/reason")
                        .and_then(Value::as_str)
                        .map(|r| format!(" [failure: {r}]"))
                        .unwrap_or_default();
                    println!(
                        "{}\t{}\t{}\t{}\t{}{}{}",
                        w["workerId"].as_str().unwrap_or_default(),
                        w["phase"].as_str().unwrap_or_default(),
                        w["provider"].as_str().unwrap_or_default(),
                        w["isolation"].as_str().unwrap_or("-"),
                        w["label"].as_str().unwrap_or_default(),
                        wait_note,
                        fail_note,
                    );
                }
            } else {
                for w in answer["workers"].as_array().into_iter().flatten() {
                    println!(
                        "{}\t{}\t{}\t{}\t{}",
                        w["id"].as_str().unwrap_or_default(),
                        w["status"].as_str().unwrap_or_default(),
                        w["provider"].as_str().unwrap_or_default(),
                        w.pointer("/lineage/isolation")
                            .and_then(Value::as_str)
                            .unwrap_or("-"),
                        w["title"].as_str().unwrap_or_default(),
                    );
                }
            }
            Ok(())
        }
        ["wait", ids @ ..] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.wait.request",
                    "token": token,
                    "parentAgentId": parent,
                    "workerIds": if ids.is_empty() { Value::Null } else { json!(ids) },
                    "wakeGroupId": group,
                    "all": wait_all,
                    "timeoutSecs": timeout_secs,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                for w in answer["completed"].as_array().into_iter().flatten() {
                    println!(
                        "[{}] {} ({}) · {}",
                        w["phase"].as_str().unwrap_or("completed"),
                        w["label"]
                            .as_str()
                            .or_else(|| w["workerId"].as_str())
                            .unwrap_or_default(),
                        w["provider"].as_str().unwrap_or_default(),
                        w["workerId"].as_str().unwrap_or_default(),
                    );
                    if let Some(reply) = w["lastReply"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        println!("{reply}");
                    }
                }
                for w in answer["waitingOnHuman"].as_array().into_iter().flatten() {
                    let tools: Vec<&str> = w["tools"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .collect();
                    println!(
                        "[waiting_human] {} ({}) needs approval: {}",
                        w["label"]
                            .as_str()
                            .or_else(|| w["workerId"].as_str())
                            .unwrap_or_default(),
                        w["workerId"].as_str().unwrap_or_default(),
                        tools.join(", "),
                    );
                }
                for w in answer["stillRunning"].as_array().into_iter().flatten() {
                    println!(
                        "[running] {} ({})",
                        w["label"]
                            .as_str()
                            .or_else(|| w["workerId"].as_str())
                            .unwrap_or_default(),
                        w["workerId"].as_str().unwrap_or_default(),
                    );
                }
                if answer["timedOut"] == true {
                    println!("Timed out waiting for workers.");
                }
                if let Some(next) = answer["next"].as_str() {
                    println!("Next: {next}");
                }
            }
            Ok(())
        }
        ["send", worker_id, rest_words @ ..] => {
            let text = read_cli_prompt(prompt_file.as_deref(), rest_words)?;
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.send.request",
                    "token": token,
                    "workerId": worker_id,
                    "text": text,
                    "deliveryMode": delivery_mode,
                    "notifyParent": notify_parent,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                let delivery = answer["delivery"].as_str().unwrap_or("dispatched");
                println!("Sent to worker {worker_id} ({delivery})");
                if let Some(next) = answer["next"].as_str() {
                    println!("Next: {next}");
                }
            }
            Ok(())
        }
        ["read", worker_id] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.read.request",
                    "token": token,
                    "workerId": worker_id,
                    "tail": tail,
                    "offset": offset,
                    "full": full,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!(
                    "Worker {} ({} / {}) [{}]",
                    worker_id,
                    answer["provider"].as_str().unwrap_or_default(),
                    answer["model"].as_str().unwrap_or("default"),
                    answer["status"].as_str().unwrap_or_default(),
                );
                if let Some(diff) = answer.get("diffStat").filter(|d| d.is_object()) {
                    println!(
                        "Diff: +{} / -{}",
                        diff["additions"].as_u64().unwrap_or(0),
                        diff["deletions"].as_u64().unwrap_or(0)
                    );
                }
                if offset.is_some() {
                    println!("\n{}", answer["lastReply"].as_str().unwrap_or_default());
                } else {
                    for m in answer["messages"].as_array().into_iter().flatten() {
                        println!(
                            "\n[{}] {}",
                            m["role"].as_str().unwrap_or_default(),
                            m["text"].as_str().unwrap_or_default()
                        );
                    }
                }
                if let Some(next) = answer["next"].as_str() {
                    println!("\nNext: {next}");
                }
            }
            Ok(())
        }
        ["diff", worker_id] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.diff.request",
                    "token": token,
                    "workerId": worker_id,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                let files = answer["files"].as_array();
                let count = files.map_or(0, Vec::len);
                let add = answer
                    .pointer("/diffStat/additions")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let del = answer
                    .pointer("/diffStat/deletions")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                println!("Worker {worker_id} diff ({count} files, +{add} -{del}):");
                for f in files.into_iter().flatten() {
                    println!(
                        "  {} (+{} -{})",
                        f["path"].as_str().unwrap_or_default(),
                        f["additions"].as_u64().unwrap_or(0),
                        f["deletions"].as_u64().unwrap_or(0),
                    );
                    for h in f["hunks"].as_array().into_iter().flatten() {
                        println!(
                            "    @@ -{},{} +{},{} @@",
                            h["oldStart"].as_u64().unwrap_or(0),
                            h["oldCount"].as_u64().unwrap_or(0),
                            h["newStart"].as_u64().unwrap_or(0),
                            h["newCount"].as_u64().unwrap_or(0),
                        );
                        for line in h["lines"].as_array().into_iter().flatten() {
                            let prefix = match line["type"].as_str() {
                                Some("add") => '+',
                                Some("remove") => '-',
                                _ => ' ',
                            };
                            println!(
                                "    {prefix}{}",
                                line["content"].as_str().unwrap_or_default()
                            );
                        }
                    }
                }
            }
            Ok(())
        }
        ["artifacts", worker_id] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.artifacts.request",
                    "token": token,
                    "workerId": worker_id,
                    "path": path_arg,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else if let Some(file) = answer.get("file").filter(|f| f.is_object()) {
                if file["isBinary"] == true {
                    println!(
                        "{} (binary, {} bytes)",
                        file["relativePath"].as_str().unwrap_or_default(),
                        file["sizeBytes"].as_u64().unwrap_or(0),
                    );
                } else {
                    print!("{}", file["content"].as_str().unwrap_or_default());
                    if file["truncated"] == true {
                        println!("\n…(truncated)");
                    }
                }
            } else {
                for a in answer["artifacts"].as_array().into_iter().flatten() {
                    println!(
                        "{}\t{} bytes\t{}",
                        a["relativePath"].as_str().unwrap_or_default(),
                        a["sizeBytes"].as_u64().unwrap_or(0),
                        a["modifiedAt"].as_str().unwrap_or_default(),
                    );
                }
            }
            Ok(())
        }
        ["apply", worker_id] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.apply.request",
                    "token": token,
                    "workerId": worker_id,
                    "removeWorktree": remove_worktree,
                    "overwrite": overwrite,
                    "paths": if paths_arg.is_empty() { Value::Null } else { json!(paths_arg) },
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!("Applied worker {worker_id}");
            }
            Ok(())
        }
        ["cleanup", worker_id] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.cleanup.request",
                    "token": token,
                    "workerId": worker_id,
                    "force": force,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!("Cleaned up worker {worker_id}");
            }
            Ok(())
        }
        ["cancel", worker_id] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.worker.cancel.request",
                    "token": token,
                    "workerId": worker_id,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!("Canceled worker {worker_id}");
            }
            Ok(())
        }
        _ => Err(
            "Usage: aries worker status|wait|send|read|diff|artifacts|apply|cleanup|cancel ..."
                .into(),
        ),
    }
}
