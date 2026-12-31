use super::read_cli_prompt;
use crate::{client::request, config, orchestration};
use serde_json::{Map, Value, json};
use std::{env, path::Path};

fn push_csv(target: &mut Vec<String>, raw: &str) {
    target.extend(
        raw.split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
    );
}

fn print_providers(providers: &Value, indent: &str) {
    for p in providers.as_array().into_iter().flatten() {
        let prov = p["provider"].as_str().unwrap_or_default();
        let status = p["status"].as_str().unwrap_or_default();
        let models: Vec<String> = p["models"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| {
                let id = m["id"].as_str()?;
                Some(if m["isDefault"] == true {
                    format!("{id} (default)")
                } else {
                    id.to_owned()
                })
            })
            .collect();
        let summary = if models.is_empty() {
            "(default)".to_owned()
        } else {
            models.join(", ")
        };
        println!("{indent}{prov}\t[{status}]\t{summary}");
        for role in p["roles"].as_array().into_iter().flatten() {
            let name = role["name"].as_str().unwrap_or_default();
            let description = role["description"].as_str().unwrap_or_default();
            println!("{indent}  @{name}\t{description}");
        }
    }
}

pub(super) async fn cli_delegate(home: &Path, args: &[String]) -> Result<(), crate::Error> {
    let mut to = None;
    let mut agent_host = None;
    let mut route_strategy = None;
    let mut prefer_quota = false;
    let mut require_caps = Vec::new();
    let mut exclude_providers = Vec::new();
    let mut fallbacks = Vec::new();
    let mut role = None;
    let mut isolation = None;
    let mut group = None;
    let mut label = None;
    let mut effort = None;
    let mut timeout_secs = None;
    let mut from_dirty = None;
    let mut notify_parent = true;
    let mut context_mode = None;
    let mut attachments = Vec::new();
    let mut prompt_file: Option<String> = None;
    let mut parent = None;
    let mut as_json = false;
    let mut list_only = false;
    let mut words = Vec::new();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--help" | "-h" => {
                println!(
                    "Usage: aries delegate [--agent-host NAME|ID] [--to <@role|provider|provider:model> | --route different_provider|different_family|any] [--prefer-quota] [--require CAP]... [--exclude PROVIDER]... [--fallback SPEC1,SPEC2] [--role NAME] [--isolation readonly|isolated|worktree|shared] [--context clean|brief|attach|diff|fork] [--attach FILE|board:ITEM_ID]... [--notify|--no-notify] [--group ID] [--label NAME] [--effort LEVEL] [--timeout SECS] [--no-from-dirty] [--prompt-file FILE] [--json] [PROMPT...]\n\
                     Without `--to` or `--route`, an authenticated agent delegates to a ready provider from another family.\n\
                     --agent-host runs the worker with the agent of a paired computer, on this computer's folder: its account thinks, the files and commands stay here. Only Claude Code can do this. The Aries desktop app must be open here, and Aries on the other computer. If that computer cannot be reached the command fails; nothing runs here instead.\n\
                     Use --to @name for a saved role. --role NAME applies execution defaults to the routed provider.\n\
                     Use `aries delegate --list [--json]` to list saved roles, providers, models, capabilities, cached quota, and paired computers whose agents can be used.\n\
                     Reads prompt from stdin when piped."
                );
                return Ok(());
            }
            "--home" => {
                rest.next();
            }
            "--list" => list_only = true,
            "--agent-host" => {
                agent_host = Some(rest.next().ok_or("--agent-host needs a value")?.clone())
            }
            "--to" => to = Some(rest.next().ok_or("--to needs a value")?.clone()),
            "--route" => route_strategy = Some(rest.next().ok_or("--route needs a value")?.clone()),
            "--prefer-quota" => prefer_quota = true,
            "--require" => push_csv(
                &mut require_caps,
                rest.next().ok_or("--require needs a capability name")?,
            ),
            "--exclude" => push_csv(
                &mut exclude_providers,
                rest.next().ok_or("--exclude needs a provider name")?,
            ),
            "--fallback" => push_csv(
                &mut fallbacks,
                rest.next().ok_or("--fallback needs one or more targets")?,
            ),
            "--role" => role = Some(rest.next().ok_or("--role needs a value")?.clone()),
            "--isolation" => {
                isolation = Some(rest.next().ok_or("--isolation needs a value")?.clone())
            }
            "--group" => group = Some(rest.next().ok_or("--group needs a value")?.clone()),
            "--label" => label = Some(rest.next().ok_or("--label needs a value")?.clone()),
            "--effort" => effort = Some(rest.next().ok_or("--effort needs a value")?.clone()),
            "--timeout" => {
                timeout_secs = Some(
                    rest.next()
                        .ok_or("--timeout needs seconds")?
                        .parse::<u64>()
                        .map_err(|_| "--timeout must be a non-negative integer (seconds)")?,
                );
            }
            "--from-dirty" => from_dirty = Some(true),
            "--no-from-dirty" => from_dirty = Some(false),
            "--notify" => notify_parent = true,
            "--no-notify" => notify_parent = false,
            "--context" => {
                context_mode = Some(rest.next().ok_or("--context needs a value")?.clone())
            }
            "--attach" => {
                let raw = rest.next().ok_or("--attach needs a file path")?.trim();
                let item = match raw.strip_prefix("board:") {
                    Some(item_id) => json!({"kind": "board", "itemId": item_id.trim()}),
                    None => json!({"kind": "file", "path": raw}),
                };
                attachments.push(item);
            }
            "--prompt-file" => {
                prompt_file = Some(rest.next().ok_or("--prompt-file needs a value")?.clone())
            }
            "--parent" => parent = Some(rest.next().ok_or("--parent needs a value")?.clone()),
            "--json" => as_json = true,
            _ => words.push(arg.as_str()),
        }
    }
    let token = env::var("ARIES_AGENT_TOKEN").ok();
    if list_only {
        let targets = match request(
            home,
            json!({"type": "agent.orchestration.targets.request", "token": token}),
        )
        .await
        {
            Ok(answer) if answer["providers"].is_array() => answer,
            _ => orchestration::list_targets(&config::read(home)?),
        };
        if as_json {
            println!("{}", serde_json::to_string_pretty(&targets)?);
            return Ok(());
        }
        print_providers(&targets["providers"], "");
        for host in targets["agentHosts"].as_array().into_iter().flatten() {
            println!(
                "\nOn {} (--agent-host {})\t[{}]",
                host["name"].as_str().unwrap_or_default(),
                host["id"].as_str().unwrap_or_default(),
                host["status"].as_str().unwrap_or_default(),
            );
            if let Some(error) = host["error"].as_str() {
                println!("  {error}");
            }
            print_providers(&host["providers"], "  ");
        }
        return Ok(());
    }
    let prompt = read_cli_prompt(prompt_file.as_deref(), &words)?;
    if token.is_none() && parent.is_none() {
        return Err(
            "ARIES_AGENT_TOKEN is not set (run inside an Aries agent session or pass --parent AGENT_ID)"
                .into(),
        );
    }
    let mut route = Map::new();
    if let Some(strat) = route_strategy {
        route.insert("strategy".into(), json!(strat));
    }
    if prefer_quota {
        route.insert("preferQuota".into(), json!(true));
    }
    for (key, vals) in [
        ("requireCapabilities", require_caps),
        ("excludeProviders", exclude_providers),
        ("fallback", fallbacks),
    ] {
        if !vals.is_empty() {
            route.insert(key.into(), json!(vals));
        }
    }
    let route_val = if route.is_empty() {
        Value::Null
    } else {
        Value::Object(route)
    };
    let context_val = if context_mode.is_some() || !attachments.is_empty() {
        let mut c = json!({ "mode": context_mode.unwrap_or_else(|| "attach".to_owned()) });
        if !attachments.is_empty() {
            c["attachments"] = json!(attachments);
        }
        c
    } else {
        Value::Null
    };
    let answer = request(
        home,
        json!({
            "type": "agent.worker.spawn.request",
            "token": token,
            "parentAgentId": parent,
            "to": to,
            "agentHost": agent_host,
            "route": route_val,
            "context": context_val,
            "role": role,
            "isolation": isolation,
            "wakeGroupId": group,
            "label": label,
            "thinkingOptionId": effort,
            "timeoutSecs": timeout_secs,
            "fromDirty": from_dirty,
            "prompt": prompt,
            "notifyParent": notify_parent,
        }),
    )
    .await?;
    if as_json {
        println!("{}", serde_json::to_string_pretty(&answer)?);
        return Ok(());
    }
    let route_note = answer["routeReason"]
        .as_str()
        .map(|r| format!(", route={r}"))
        .unwrap_or_default();
    println!(
        "Delegated worker {}{} ({} / {}, isolation={}, remainingDepth={}{route_note})",
        answer["workerId"].as_str().unwrap_or_default(),
        answer["agentHost"]["name"]
            .as_str()
            .map(|name| format!(" to {name}"))
            .unwrap_or_default(),
        answer["agent"]["provider"].as_str().unwrap_or_default(),
        answer["agent"]["model"].as_str().unwrap_or("default"),
        answer["isolation"].as_str().unwrap_or_default(),
        answer["remainingDepth"].as_u64().unwrap_or(0),
    );
    if let Some(note) = answer["note"].as_str() {
        println!("Note: {note}");
    }
    if let Some(next) = answer["next"].as_str() {
        println!("Next: {next}");
    }
    Ok(())
}
