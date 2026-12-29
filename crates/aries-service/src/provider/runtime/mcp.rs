use super::super::contract::Start;
use super::discovery::aries_bin;
use serde_json::{Value, json};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct OrchMcpSpec {
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

pub(crate) fn orch_mcp_spec(start: &Start) -> Option<OrchMcpSpec> {
    if !start.orchestration.can_orchestrate && !start.orchestration.can_message {
        return None;
    }
    let home = start.orchestration.aries_home.as_deref()?;
    let bin = aries_bin(home);
    let home_str = home.display().to_string();
    let mut env = Vec::new();
    for key in ["ARIES_AGENT_TOKEN", "ARIES_AGENT_ID", "ARIES_SERVICE_HOME"] {
        if let Some((_, val)) = start.env.iter().find(|(k, _)| k == key) {
            env.push((key.to_owned(), val.clone()));
        } else if key == "ARIES_SERVICE_HOME" {
            env.push((key.to_owned(), home_str.clone()));
        }
    }
    let mut args = vec!["mcp-orch".to_owned(), "--home".to_owned(), home_str];
    if !start.orchestration.can_orchestrate {
        args.push(crate::orchestration::MESSAGES_ONLY.to_owned());
    }
    Some(OrchMcpSpec {
        command: bin.display().to_string(),
        args,
        env,
    })
}

pub(crate) fn memory_mcp_spec(start: &Start) -> Option<OrchMcpSpec> {
    if !start.orchestration.memory {
        return None;
    }
    let home = start.orchestration.aries_home.as_deref()?;
    let token = start.env.iter().find(|(k, _)| k == "ARIES_MEMORY_TOKEN")?;
    let home_str = home.display().to_string();
    Some(OrchMcpSpec {
        command: aries_bin(home).display().to_string(),
        args: vec!["mcp-memory".to_owned(), "--home".to_owned(), home_str],
        env: vec![token.clone()],
    })
}

pub(crate) fn todo_mcp_spec(start: &Start) -> Option<OrchMcpSpec> {
    if !start.orchestration.todo {
        return None;
    }
    let home = start.orchestration.aries_home.as_deref()?;
    let token = start.env.iter().find(|(k, _)| k == "ARIES_TODO_TOKEN")?;
    let home_str = home.display().to_string();
    Some(OrchMcpSpec {
        command: aries_bin(home).display().to_string(),
        args: vec!["mcp-todo".to_owned(), "--home".to_owned(), home_str],
        env: vec![token.clone()],
    })
}

pub(crate) fn computer_mcp_spec(start: &Start) -> Option<OrchMcpSpec> {
    let driver = start.computer.as_deref()?;
    Some(OrchMcpSpec {
        command: driver.display().to_string(),
        args: crate::computer::args(),
        env: crate::computer::QUIET
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect(),
    })
}

pub(crate) fn skydive_mcp_spec(start: &Start) -> Option<OrchMcpSpec> {
    let program = start.skydive.as_deref()?;
    Some(OrchMcpSpec {
        command: program.display().to_string(),
        args: crate::computer::SKYDIVE_ARGS.map(str::to_owned).to_vec(),
        env: Vec::new(),
    })
}

pub(crate) fn acp_skydive_mcp_server(start: &Start) -> Option<Value> {
    let spec = skydive_mcp_spec(start)?;
    Some(json!({
        "name": crate::computer::SKYDIVE,
        "command": spec.command,
        "args": spec.args,
        "env": [],
    }))
}

pub(crate) fn acp_computer_mcp_server(start: &Start) -> Option<Value> {
    let spec = computer_mcp_spec(start)?;
    let env: Vec<Value> = spec
        .env
        .into_iter()
        .map(|(name, value)| json!({"name": name, "value": value}))
        .collect();
    Some(json!({
        "name": crate::computer::SERVER,
        "command": spec.command,
        "args": spec.args,
        "env": env,
    }))
}

pub(crate) fn acp_memory_mcp_server(start: &Start) -> Option<Value> {
    let spec = memory_mcp_spec(start)?;
    let env: Vec<Value> = spec
        .env
        .into_iter()
        .map(|(name, value)| json!({"name": name, "value": value}))
        .collect();
    Some(json!({
        "name": "aries_memory",
        "command": spec.command,
        "args": spec.args,
        "env": env,
    }))
}

pub(crate) fn acp_todo_mcp_server(start: &Start) -> Option<Value> {
    let spec = todo_mcp_spec(start)?;
    let env: Vec<Value> = spec
        .env
        .into_iter()
        .map(|(name, value)| json!({"name": name, "value": value}))
        .collect();
    Some(json!({
        "name": "aries_todo",
        "command": spec.command,
        "args": spec.args,
        "env": env,
    }))
}

pub(crate) fn acp_orch_mcp_server(start: &Start) -> Option<Value> {
    let spec = orch_mcp_spec(start)?;
    let env: Vec<Value> = spec
        .env
        .into_iter()
        .map(|(name, value)| json!({"name": name, "value": value}))
        .collect();
    Some(json!({
        "name": "aries_orch",
        "command": spec.command,
        "args": spec.args,
        "env": env,
    }))
}

pub(crate) fn acp_orch_mcp_servers(start: &Start) -> Vec<Value> {
    acp_orch_mcp_server(start)
        .into_iter()
        .chain(acp_memory_mcp_server(start))
        .chain(acp_todo_mcp_server(start))
        .chain(acp_computer_mcp_server(start))
        .chain(acp_skydive_mcp_server(start))
        .collect()
}
