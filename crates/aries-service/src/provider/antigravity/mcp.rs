use super::super::Start;
use super::profile::{home, private};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

fn mcp_config_path(settings: &Value) -> Option<PathBuf> {
    Some(home(settings)?.join("config").join("mcp_config.json"))
}

fn read_mcp_file(path: &Path) -> serde_json::Map<String, Value> {
    let Ok(bytes) = std::fs::read(path) else {
        return serde_json::Map::new();
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return serde_json::Map::new();
    };
    value["mcpServers"].as_object().cloned().unwrap_or_default()
}

fn mcp_pairs(value: &Value) -> Vec<Value> {
    if let Some(arr) = value.as_array() {
        return arr
            .iter()
            .filter_map(|item| {
                let name = item["name"].as_str()?.trim();
                let val = item["value"].as_str()?;
                (!name.is_empty()).then(|| json!({"name": name, "value": val}))
            })
            .collect();
    }
    value
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| {
            let k = k.trim();
            let s = v.as_str()?;
            (!k.is_empty()).then(|| json!({"name": k, "value": s}))
        })
        .collect()
}

fn mcp_server_row(name: &str, entry: &Value, scope: &str, editable: bool) -> Value {
    let disabled = entry["disabled"] == true;
    let url = entry["serverUrl"]
        .as_str()
        .or_else(|| entry["url"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let (transport, target) = if let Some(url) = url {
        let transport = if entry["type"].as_str() == Some("sse") {
            "sse"
        } else {
            "http"
        };
        (transport, url.to_owned())
    } else {
        let cmd = entry["command"].as_str().unwrap_or_default().trim();
        let args: Vec<&str> = entry["args"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let mut parts = Vec::new();
        if !cmd.is_empty() {
            parts.push(cmd);
        }
        parts.extend(args);
        ("stdio", parts.join(" "))
    };
    json!({
        "name": name,
        "status": if disabled { "disabled" } else { "enabled" },
        "scope": scope,
        "target": target,
        "transport": transport,
        "editable": editable,
        "tools": Value::Null,
        "error": "",
    })
}

pub fn list_mcp_servers(settings: &Value, cwd: Option<&str>) -> Vec<Value> {
    let mut rows = Vec::new();
    let mut seen = HashSet::new();
    if let Some(path) = mcp_config_path(settings) {
        let mut entries: Vec<_> = read_mcp_file(&path).into_iter().collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, entry) in entries {
            seen.insert(name.clone());
            rows.push(mcp_server_row(&name, &entry, "profile", true));
        }
    }
    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let root = Path::new(dir);
        for rel in [".mcp.json", ".gemini/mcp_config.json"] {
            let mut entries: Vec<_> = read_mcp_file(&root.join(rel)).into_iter().collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            for (name, entry) in entries {
                if seen.insert(name.clone()) {
                    rows.push(mcp_server_row(&name, &entry, "project", false));
                }
            }
        }
    }
    rows
}

pub fn mutate_mcp_server(
    settings: &Value,
    action: &str,
    params: &Value,
    cwd: Option<&str>,
) -> Result<Vec<Value>, String> {
    let path = mcp_config_path(settings).ok_or_else(|| "No folder for Antigravity".to_owned())?;
    let name = params["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 120 && !s.chars().any(|c| c.is_control()))
        .ok_or_else(|| "Invalid MCP server name".to_owned())?;
    let mut doc = std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if !doc["mcpServers"].is_object() {
        doc["mcpServers"] = json!({});
    }
    let servers = doc["mcpServers"].as_object_mut().unwrap();
    match action {
        "add" => {
            let target = params["target"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Command or URL is required".to_owned())?;
            let is_url = target.starts_with("http://") || target.starts_with("https://");
            let transport = match params["transport"].as_str() {
                Some("http") => "http",
                Some("sse") => "sse",
                Some("stdio") => "stdio",
                _ if is_url => "http",
                _ => "stdio",
            };
            let entry = if matches!(transport, "http" | "sse") {
                if !is_url {
                    return Err(
                        "HTTP/SSE MCP server URL must start with http:// or https://".into(),
                    );
                }
                let mut obj = json!({"serverUrl": target, "disabled": false});
                if transport == "sse" {
                    obj["type"] = json!("sse");
                }
                if let Some(headers) = params["headers"].as_object()
                    && !headers.is_empty()
                {
                    obj["headers"] = Value::Object(headers.clone());
                }
                obj
            } else {
                let args: Vec<Value> = params["args"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str().map(|s| json!(s)))
                    .collect();
                let mut obj = json!({"command": target, "args": args, "disabled": false});
                if let Some(env) = params["env"].as_object()
                    && !env.is_empty()
                {
                    obj["env"] = Value::Object(env.clone());
                }
                obj
            };
            servers.insert(name.to_owned(), entry);
        }
        "remove" => {
            servers.remove(name);
        }
        "toggle" => {
            let enabled = params["enabled"].as_bool().unwrap_or(true);
            let entry = servers
                .get_mut(name)
                .and_then(Value::as_object_mut)
                .ok_or_else(|| format!("MCP server {name} is not in this profile"))?;
            entry.insert("disabled".to_owned(), json!(!enabled));
        }
        other => return Err(format!("Unsupported MCP action: {other}")),
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        private(parent, 0o700).map_err(|e| e.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(&doc).map_err(|e| e.to_string())?;
    std::fs::write(&path, [bytes, b"\n".to_vec()].concat()).map_err(|e| e.to_string())?;
    private(&path, 0o600).map_err(|e| e.to_string())?;
    Ok(list_mcp_servers(settings, cwd))
}

pub(super) fn session_mcp_servers(
    settings: &Value,
    cwd: &str,
    supports_http: bool,
    supports_sse: bool,
) -> Vec<Value> {
    let mut seen: HashSet<String> = mcp_config_path(settings)
        .map(|p| read_mcp_file(&p).into_iter().map(|(k, _)| k).collect())
        .unwrap_or_default();
    let mut out = Vec::new();
    let root = Path::new(cwd);
    for rel in [".mcp.json", ".gemini/mcp_config.json"] {
        let mut entries: Vec<_> = read_mcp_file(&root.join(rel)).into_iter().collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, entry) in entries {
            if entry["disabled"] == true || !seen.insert(name.clone()) {
                continue;
            }
            let url = entry["serverUrl"]
                .as_str()
                .or_else(|| entry["url"].as_str())
                .map(str::trim)
                .filter(|s| s.starts_with("http://") || s.starts_with("https://"));
            if let Some(url) = url {
                let transport = if entry["type"].as_str() == Some("sse") {
                    "sse"
                } else {
                    "http"
                };
                if (transport == "http" && !supports_http) || (transport == "sse" && !supports_sse)
                {
                    continue;
                }
                out.push(json!({
                    "type": transport,
                    "name": name,
                    "url": url,
                    "headers": mcp_pairs(&entry["headers"]),
                }));
            } else if let Some(cmd) = entry["command"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let args: Vec<Value> = entry["args"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str().map(|s| json!(s)))
                    .collect();
                out.push(json!({
                    "name": name,
                    "command": cmd,
                    "args": args,
                    "env": mcp_pairs(&entry["env"]),
                }));
            }
        }
    }
    out
}

pub(super) fn session_mcp_servers_for(
    start: &Start,
    supports_http: bool,
    supports_sse: bool,
) -> Vec<Value> {
    let mut out = session_mcp_servers(&start.settings, &start.cwd, supports_http, supports_sse);
    if let Some(orch) = super::super::acp_orch_mcp_server(start) {
        out.retain(|s| {
            let name = s["name"].as_str().unwrap_or_default();
            name != "aries_orch" && name != "aries-orch"
        });
        out.push(orch);
    }
    if let Some(memory) = super::super::acp_memory_mcp_server(start)
        && !out.iter().any(|s| s["name"] == "aries_memory")
    {
        out.push(memory);
    }
    out.retain(|s| {
        let name = s["name"].as_str().unwrap_or_default();
        name != "aries_todo" && name != "aries-todo"
    });
    if let Some(todo) = super::super::acp_todo_mcp_server(start) {
        out.push(todo);
    }
    if let Some(computer) = super::super::acp_computer_mcp_server(start)
        && !out.iter().any(|s| s["name"] == crate::computer::SERVER)
    {
        out.push(computer);
    }
    if let Some(skydive) = super::super::acp_skydive_mcp_server(start)
        && !out.iter().any(|s| s["name"] == crate::computer::SKYDIVE)
    {
        out.push(skydive);
    }
    out
}
