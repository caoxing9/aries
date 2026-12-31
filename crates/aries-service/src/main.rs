mod account;
mod agent_env;
mod agent_usage;
mod artifacts;
mod borrow;
mod claude_usage;
mod cli;
mod client;
mod computer;
mod config;
mod daemon;
mod env;
mod experiments;
mod files;
#[cfg(test)]
mod formal_verify;
mod git;
mod github;
mod habits;
mod history;
mod host;
mod import;
mod lens;
mod limits;
mod magpie;
mod mcp_servers;
mod memory;
mod models;
mod orchestration;
mod pack;
#[cfg(test)]
mod pbt_tests;
mod peers;
#[cfg(test)]
mod perf_bench;
mod pictures;
mod platform;
mod plugin;
mod policy;
mod projects;
mod provider;
mod push;
mod roles;
mod schedule;
mod server;
mod shell;
mod skills;
mod skills_market;
mod skills_usage;
mod speech;
mod state;
mod terminal;
mod timeline;
mod todo;
mod transfer;
mod usage_scan;
mod vars;
mod worktree_gc;

use std::{env as environment, fs, path::PathBuf};

pub(crate) use client::{request_service, request_service_with_todo_token};

pub(crate) type Error = Box<dyn std::error::Error>;

fn main() -> Result<(), Error> {
    let args: Vec<_> = environment::args().skip(1).collect();
    if matches!(
        (
            args.first().map(String::as_str),
            args.get(1).map(String::as_str)
        ),
        (Some("daemon"), Some("run" | "start"))
    ) {
        env::scrub_daemon();
    }
    env::scrub();
    platform::ensure_home();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(run())
}

async fn run() -> Result<(), Error> {
    let args: Vec<_> = environment::args().skip(1).collect();
    if args.as_slice() == ["--version"] {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    let explicit = args
        .windows(2)
        .find(|pair| pair[0] == "--home")
        .map(|pair| PathBuf::from(&pair[1]));
    let home = explicit
        .or_else(|| environment::var_os("ARIES_SERVICE_HOME").map(PathBuf::from))
        .or_else(|| {
            environment::var_os("HOME").map(|home| PathBuf::from(home).join(".aries/service"))
        })
        .ok_or("Missing service home")?;
    let mut directory = fs::DirBuilder::new();
    directory.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory.create(&home)?;
    if cli::dispatch(&home, &args).await? {
        return Ok(());
    }
    daemon::dispatch(home, &args).await
}
