use super::read_cli_prompt;
use crate::client::request;
use serde_json::{Value, json};
use std::{env, path::Path};

pub(super) async fn cli_board(home: &Path, args: &[String]) -> Result<(), crate::Error> {
    let mut as_json = false;
    let mut clear_all = false;
    let mut agent_id = None;
    let mut board_id = None;
    let mut title = None;
    let mut kind = None;
    let mut summary = None;
    let mut source_file = None;
    let mut max_bytes = None;
    let mut words = Vec::new();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--help" | "-h" => {
                println!(
                    "Usage:\n  aries board list [--agent AGENT_ID | --board BOARD_ID] [--json]\n  aries board read ITEM_ID [--max-bytes N] [--json]\n  aries board publish --title TITLE [--kind note|file|diff|verdict] [--summary TEXT] [--file PATH] [--json] [CONTENT...]\n  aries board update ITEM_ID [--title TITLE] [--summary TEXT] [--json] [CONTENT...]\n  aries board delete (ITEM_ID | --all) [--agent AGENT_ID | --board BOARD_ID] [--json]"
                );
                return Ok(());
            }
            "--home" => {
                rest.next();
            }
            "--json" => as_json = true,
            "--all" => clear_all = true,
            "--agent" => agent_id = Some(rest.next().ok_or("--agent needs a value")?.clone()),
            "--board" => board_id = Some(rest.next().ok_or("--board needs a value")?.clone()),
            "--title" => title = Some(rest.next().ok_or("--title needs a value")?.clone()),
            "--kind" => kind = Some(rest.next().ok_or("--kind needs a value")?.clone()),
            "--summary" => summary = Some(rest.next().ok_or("--summary needs a value")?.clone()),
            "--file" | "--source" => {
                source_file = Some(rest.next().ok_or("--file needs a path")?.clone())
            }
            "--max-bytes" => {
                max_bytes = Some(
                    rest.next()
                        .ok_or("--max-bytes needs a number")?
                        .parse::<u64>()
                        .map_err(|_| "--max-bytes must be a positive integer")?,
                );
            }
            _ => words.push(arg.as_str()),
        }
    }
    let token = env::var("ARIES_AGENT_TOKEN").ok();
    match words.as_slice() {
        ["list"] | [] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.board.list.request",
                    "token": token,
                    "agentId": agent_id,
                    "boardId": board_id,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                for it in answer["items"].as_array().into_iter().flatten() {
                    println!(
                        "{}\t[{}]\t{}\t{}",
                        it["id"].as_str().unwrap_or_default(),
                        it["kind"].as_str().unwrap_or("note"),
                        it["title"].as_str().unwrap_or_default(),
                        it["summary"].as_str().unwrap_or_default(),
                    );
                }
            }
            Ok(())
        }
        ["read", item_id] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.board.read.request",
                    "token": token,
                    "agentId": agent_id,
                    "boardId": board_id,
                    "itemId": item_id,
                    "maxBytes": max_bytes,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                print!("{}", answer["content"].as_str().unwrap_or_default());
                if answer["truncated"] == true {
                    println!("\n…(truncated)");
                }
            }
            Ok(())
        }
        ["publish", rest_words @ ..] => {
            let title = title.ok_or("--title is required for `aries board publish`")?;
            let content = source_file
                .is_none()
                .then(|| read_cli_prompt(None, rest_words))
                .transpose()?;
            let answer = request(
                home,
                json!({
                    "type": "agent.board.publish.request",
                    "token": token,
                    "agentId": agent_id,
                    "title": title,
                    "kind": kind,
                    "summary": summary,
                    "content": content,
                    "sourcePath": source_file,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!(
                    "Published board item {} -> {}",
                    answer
                        .pointer("/item/id")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                    answer["absolutePath"].as_str().unwrap_or_default(),
                );
            }
            Ok(())
        }
        ["update", item_id, rest_words @ ..] => {
            let content = read_cli_prompt(None, rest_words)?;
            let answer = request(
                home,
                json!({
                    "type": "agent.board.update.request",
                    "token": token,
                    "agentId": agent_id,
                    "boardId": board_id,
                    "itemId": item_id,
                    "title": title,
                    "summary": summary,
                    "content": content,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!(
                    "Updated board item {} -> {}",
                    answer
                        .pointer("/item/id")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                    answer["absolutePath"].as_str().unwrap_or_default(),
                );
            }
            Ok(())
        }
        ["delete", item_id] if !clear_all => {
            let answer = request(
                home,
                json!({
                    "type": "agent.board.delete.request",
                    "token": token,
                    "agentId": agent_id,
                    "boardId": board_id,
                    "itemId": item_id,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!("Deleted board item {item_id}");
            }
            Ok(())
        }
        ["delete"] | ["clear"] if clear_all || words == ["clear"] => {
            let answer = request(
                home,
                json!({
                    "type": "agent.board.delete.request",
                    "token": token,
                    "agentId": agent_id,
                    "boardId": board_id,
                    "clearAll": true,
                }),
            )
            .await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&answer)?);
            } else {
                println!(
                    "Cleared {} board item(s)",
                    answer["deletedCount"].as_u64().unwrap_or(0)
                );
            }
            Ok(())
        }
        _ => Err("Usage: aries board list|read|publish|update|delete ...".into()),
    }
}
