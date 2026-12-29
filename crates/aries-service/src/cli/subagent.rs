use serde_json::{Value, json};
use std::{env as environment, path::Path};

pub(super) async fn cli_subagent(home: &Path, args: &[String]) -> Result<(), crate::Error> {
    let mut as_json = false;
    let mut all = false;
    let mut force = false;
    let mut parent: Option<String> = None;
    let mut words: Vec<&str> = Vec::new();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--help" | "-h" => {
                println!(
                    "Usage:\n  aries subagent list [--parent AGENT_ID] [--json]\n  aries subagent delete (SUBAGENT_ID... | --all) [--parent AGENT_ID] [--force] [--json]"
                );
                return Ok(());
            }
            "--home" => {
                rest.next();
            }
            "--json" => as_json = true,
            "--all" => all = true,
            "--force" => force = true,
            "--parent" => parent = Some(rest.next().ok_or("--parent needs a value")?.clone()),
            _ => words.push(arg.as_str()),
        }
    }
    let token = environment::var("ARIES_AGENT_TOKEN").ok();
    match words.as_slice() {
        ["list"] => {
            let answer = crate::client::request(
                home,
                json!({
                    "type": "agent.provider_subagents.list.request",
                    "token": token,
                    "parentAgentId": parent,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                for s in answer["subagents"].as_array().into_iter().flatten() {
                    println!(
                        "{}\t{}\t{}\t{}",
                        s["id"].as_str().unwrap_or_default(),
                        s["status"].as_str().unwrap_or_default(),
                        s["title"].as_str().unwrap_or_default(),
                        s["subtitle"].as_str().unwrap_or_default(),
                    );
                }
            }
            Ok(())
        }
        ["delete" | "cleanup" | "rm", ids @ ..] => {
            if !all && ids.is_empty() {
                return Err(
                    "Usage: aries subagent delete (SUBAGENT_ID... | --all) [--parent AGENT_ID] [--force] [--json]"
                        .into(),
                );
            }
            let answer = crate::client::request(
                home,
                json!({
                    "type": "agent.provider_subagents.delete.request",
                    "token": token,
                    "parentAgentId": parent,
                    "subagentIds": if ids.is_empty() { Value::Null } else { json!(ids) },
                    "all": all,
                    "force": force,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                let deleted = answer["deletedIds"].as_array().map_or(0, Vec::len);
                let skipped = answer["skippedRunningIds"].as_array().map_or(0, Vec::len);
                if skipped > 0 {
                    println!("Removed {deleted} sub-agent(s) ({skipped} still running skipped)");
                } else {
                    println!("Removed {deleted} sub-agent(s)");
                }
            }
            Ok(())
        }
        _ => Err("Usage: aries subagent list|delete ...".into()),
    }
}
