mod automation;
mod board;
mod delegate;
mod plugin;
mod subagent;
mod worker;

use serde_json::json;
use std::{
    fs,
    io::{self, IsTerminal, Read},
    path::Path,
};

pub(super) fn read_cli_prompt(
    prompt_file: Option<&str>,
    words: &[&str],
) -> Result<String, crate::Error> {
    if let Some(file) = prompt_file {
        return Ok(fs::read_to_string(file)?);
    }
    if !words.is_empty() {
        return Ok(words.join(" "));
    }
    if !io::stdin().is_terminal() {
        let mut buf = String::new();
        io::stdin().read_to_string(&mut buf)?;
        if !buf.trim().is_empty() {
            return Ok(buf);
        }
    }
    Err("Prompt is required (pass inline words, --prompt-file FILE, or pipe via stdin)".into())
}

pub(crate) async fn dispatch(home: &Path, args: &[String]) -> Result<bool, crate::Error> {
    match args.first().map(String::as_str) {
        Some("speech-worker") => {
            let value = |flag: &str| {
                args.windows(2)
                    .find(|pair| pair[0] == flag)
                    .map(|pair| pair[1].as_str())
                    .unwrap_or_default()
            };
            crate::speech::work(home, value("--model"), value("--terms"))?;
        }
        Some("import") => {
            let source = args
                .get(1)
                .ok_or("Usage: aries-service import LEGACY_HOME --home NEW_HOME")?;
            let lock = crate::daemon::service_lock(home)?;
            lock.try_lock()?;
            let previous = crate::state::State::load(home)?;
            if !(previous.projects.is_empty()
                && previous.workspaces.is_empty()
                && previous.agents.is_empty())
            {
                return Err("Import requires an empty destination".into());
            }
            let state = crate::import::load(Path::new(source))?;
            state.save(home)?;
            println!(
                "Imported {} projects, {} workspaces and {} agents",
                state.projects.len(),
                state.workspaces.len(),
                state.agents.len()
            );
        }
        Some("use") => {
            let Some(id) = args.get(1) else {
                return Err("Usage: aries use PLUGIN [ARGUMENTS]".into());
            };
            let answer = match crate::client::request(
                home,
                json!({"type":"plugin/use","pluginId":id,"args":&args[2..]}),
            )
            .await
            {
                Ok(answer) => answer,
                Err(error) => {
                    let msg = error.to_string();
                    eprintln!("{msg}");
                    if msg.contains("deadline has elapsed")
                        || msg.contains("Took longer than")
                        || msg.contains("closed the connection")
                    {
                        std::process::exit(124);
                    }
                    std::process::exit(1);
                }
            };
            print!("{}", answer["output"].as_str().unwrap_or_default());
            eprint!("{}", answer["errors"].as_str().unwrap_or_default());
            let code = answer["code"].as_i64().unwrap_or(1);
            if code != 0 {
                std::process::exit(code as i32);
            }
        }
        Some("plugin" | "integration") => plugin::plugins(home, &args[1..]).await?,
        Some("delegate") => delegate::cli_delegate(home, &args[1..]).await?,
        Some("worker") => worker::cli_worker(home, &args[1..]).await?,
        Some("subagent") => subagent::cli_subagent(home, &args[1..]).await?,
        Some("board") => board::cli_board(home, &args[1..]).await?,
        Some("mcp-orch") => {
            crate::orchestration::run_mcp_stdio(
                home,
                args.iter()
                    .any(|arg| arg == crate::orchestration::MESSAGES_ONLY),
            )
            .await?;
        }
        Some("mcp-memory") => crate::memory::run_mcp_stdio(home).await?,
        Some("mcp-folder") => crate::borrow::run_mcp_stdio(home).await?,
        Some("mcp-todo") => crate::todo::run_mcp_stdio(home).await?,
        Some("todo") => crate::todo::run_cli(home, &args[1..]).await?,
        Some(action @ ("reply" | "react" | "trigger")) => {
            automation::automation(home, action, &args[1..]).await?;
        }
        _ => return Ok(false),
    }
    Ok(true)
}
