use super::super::{
    AccessPolicy, Process, Start, computer_mcp_spec, memory_mcp_spec, orch_mcp_spec,
    skydive_mcp_spec, todo_mcp_spec,
};
use serde_json::{Value, json};
use std::{io, path::Path};

pub(super) fn server_args(settings: &Value) -> io::Result<Vec<String>> {
    let mut args = Vec::new();
    if let Some(endpoint) = settings
        .pointer("/env/OPENAI_BASE_URL")
        .and_then(Value::as_str)
    {
        if !settings
            .pointer("/env/OPENAI_API_KEY")
            .and_then(Value::as_str)
            .is_some_and(|key| !key.is_empty())
        {
            return Err(io::Error::other(
                "A custom Codex endpoint needs its own API key",
            ));
        }
        for option in [
            "model_provider=\"aries\"".to_owned(),
            "model_providers.aries.name=\"Aries\"".to_owned(),
            format!("model_providers.aries.base_url={}", json!(endpoint)),
            "model_providers.aries.env_key=\"OPENAI_API_KEY\"".to_owned(),
            "model_providers.aries.requires_openai_auth=false".to_owned(),
            "model_providers.aries.wire_api=\"responses\"".to_owned(),
        ] {
            args.extend(["-c".to_owned(), option]);
        }
    }
    args.push("app-server".to_owned());
    Ok(args)
}

pub(super) fn server_args_for(start: &Start) -> io::Result<Vec<String>> {
    let mut args = server_args(&start.settings)?;
    let servers = [
        ("aries_orch", orch_mcp_spec(start)),
        ("aries_memory", memory_mcp_spec(start)),
        ("aries_todo", todo_mcp_spec(start)),
        (crate::computer::SERVER, computer_mcp_spec(start)),
        (crate::computer::SKYDIVE, skydive_mcp_spec(start)),
    ];
    if servers.iter().any(|(_, spec)| spec.is_some()) {
        let app_server = args.pop().unwrap_or_else(|| "app-server".to_owned());
        for (name, spec) in servers {
            let Some(spec) = spec else { continue };
            let cmd = serde_json::to_string(&spec.command).map_err(io::Error::other)?;
            let mcp_args = serde_json::to_string(&spec.args).map_err(io::Error::other)?;
            let env_keys: Vec<&str> = spec.env.iter().map(|(k, _)| k.as_str()).collect();
            let env_vars = serde_json::to_string(&env_keys).map_err(io::Error::other)?;
            for option in [
                format!("mcp_servers.{name}.command={cmd}"),
                format!("mcp_servers.{name}.args={mcp_args}"),
                format!("mcp_servers.{name}.env_vars={env_vars}"),
            ] {
                args.extend(["-c".to_owned(), option]);
            }
        }
        args.push(app_server);
    }
    Ok(args)
}

pub(super) fn spawn(
    settings: &Value,
    cwd: &str,
    args: &[String],
    env: &[(&str, &str)],
) -> io::Result<Process> {
    share(settings);
    Process::spawn("codex", settings, cwd, args, env)
}

pub(crate) fn share(settings: &Value) {
    let Some(home) = settings["env"]["CODEX_HOME"]
        .as_str()
        .map(Path::new)
        .filter(|home| home.is_absolute() && home.is_dir())
    else {
        return;
    };
    link_usual(
        home,
        &crate::models::kept(&Value::Null, "CODEX_HOME", ".codex"),
    );
}

#[cfg(unix)]
pub(super) fn link_usual(home: &Path, usual: &Path) {
    use std::{fs, os::unix::fs::symlink};
    if home == usual
        || matches!((home.canonicalize(), usual.canonicalize()), (Ok(a), Ok(b)) if a == b)
    {
        return;
    }
    let ours = |link: &Path, under: &Path| {
        fs::read_link(link).is_ok_and(|target| target.starts_with(under) && !target.exists())
    };
    let rules = home.join("AGENTS.md");
    if ours(&rules, usual) {
        let _ = fs::remove_file(&rules);
    }
    if usual.join("AGENTS.md").is_file() && rules.symlink_metadata().is_err() {
        let _ = symlink(usual.join("AGENTS.md"), &rules);
    }
    let (skills, theirs) = (home.join("skills"), usual.join("skills"));
    for entry in fs::read_dir(&skills).into_iter().flatten().flatten() {
        if ours(&entry.path(), &theirs) {
            let _ = fs::remove_file(entry.path());
        }
    }
    for entry in fs::read_dir(&theirs).into_iter().flatten().flatten() {
        let link = skills.join(entry.file_name());
        if entry.file_name().to_string_lossy().starts_with('.')
            || !entry.path().is_dir()
            || link.symlink_metadata().is_ok()
        {
            continue;
        }
        if fs::create_dir_all(&skills).is_ok() {
            let _ = symlink(entry.path(), link);
        }
    }
}

#[cfg(not(unix))]
fn link_usual(_home: &Path, _usual: &Path) {}

pub(crate) fn features_with_speeds(
    speeds: Option<&(Vec<Value>, String)>,
    values: &Value,
) -> Vec<Value> {
    let Some((speeds, configured)) = speeds else {
        return Vec::new();
    };
    let mut options = vec![json!({"id":"default","label":"Standard","description":""})];
    options.extend(speeds.iter().cloned());
    let value = values["service_tier"]
        .as_str()
        .filter(|chosen| options.iter().any(|option| option["id"] == *chosen))
        .unwrap_or(configured.as_str());
    vec![json!({
        "id": "service_tier",
        "label": "Speed",
        "description": "Codex's service tier (Fast, Ultrafast), as each model takes them",
        "type": "select",
        "value": value,
        "options": options,
    })]
}

pub(crate) fn features(settings: &Value, values: &Value) -> Vec<Value> {
    features_with_speeds(crate::models::codex_speeds(settings).as_ref(), values)
}

pub(super) fn service_tier(start: &Start, model: Option<&str>) -> Option<String> {
    let chosen = start.features["service_tier"].as_str()?;
    let offered = model.and_then(|model| crate::models::codex_model_speeds(&start.settings, model));
    Some(match offered {
        Some(offered) if chosen != "default" && !offered.iter().any(|tier| tier == chosen) => {
            if offered.iter().any(|tier| tier == "priority") {
                "priority"
            } else {
                "default"
            }
            .to_owned()
        }
        _ => chosen.to_owned(),
    })
}

pub(super) fn thread_base_params(start: &Start) -> Value {
    let mut params = json!({"cwd": start.cwd, "model": start.model});
    if let Some(tier) = service_tier(start, start.model.as_deref()) {
        params["serviceTier"] = json!(tier);
    }
    if let Some(extra) = &start.append_system_prompt {
        params["developerInstructions"] = json!(extra);
    }
    match &start.access_policy {
        AccessPolicy::ReadOnly => {
            params["approvalPolicy"] = json!("never");
            params["sandbox"] = json!("read-only");
            return params;
        }
        AccessPolicy::IsolatedDir {
            autonomous: true, ..
        } => {
            params["approvalPolicy"] = json!("never");
            params["sandbox"] = if start.mode == "full-access" {
                json!("danger-full-access")
            } else {
                json!("workspace-write")
            };
            return params;
        }
        _ => {}
    }
    match start.mode.as_str() {
        "read-only" => {
            params["approvalPolicy"] = json!("on-request");
            params["sandbox"] = json!("read-only");
        }
        "full-access" => {
            params["approvalPolicy"] = json!("never");
            params["sandbox"] = json!("danger-full-access");
        }
        "auto-review" => {
            params["approvalPolicy"] = json!("on-request");
            params["sandbox"] = json!("workspace-write");
            params["approvalsReviewer"] = json!("auto_review");
        }
        "plan" => {
            params["approvalPolicy"] = json!("on-request");
            params["sandbox"] = json!("read-only");
        }
        _ => {}
    }
    params
}

fn is_board_shared_dir(start: &Start, dir: &str) -> bool {
    let Some(home) = start.orchestration.aries_home.as_deref() else {
        return false;
    };
    let boards_root = home.join("boards");
    let p = Path::new(dir.trim());
    p.file_name().and_then(|n| n.to_str()) == Some("shared") && p.starts_with(&boards_root)
}

pub(super) fn turn_sandbox_policy(start: &Start) -> Option<Value> {
    if start.mode == "full-access" || matches!(start.access_policy, AccessPolicy::ReadOnly) {
        return None;
    }
    let mut roots: Vec<String> = Vec::new();
    let mut push_abs = |raw: &str| {
        let trimmed = raw.trim();
        if !trimmed.is_empty()
            && Path::new(trimmed).is_absolute()
            && !roots.iter().any(|r| r == trimmed)
        {
            roots.push(trimmed.to_owned());
        }
    };
    if let AccessPolicy::IsolatedDir {
        run_dir,
        git_dir,
        autonomous: true,
        ..
    } = &start.access_policy
    {
        push_abs(run_dir);
        if let Some(gd) = git_dir.as_deref() {
            push_abs(gd);
        }
        return (!roots.is_empty())
            .then(|| json!({"type": "workspaceWrite", "writableRoots": roots}));
    }
    let writable_extra: Vec<&str> = start
        .additional_directories
        .iter()
        .map(String::as_str)
        .filter(|dir| !is_board_shared_dir(start, dir))
        .collect();
    if !writable_extra.is_empty() && !matches!(start.mode.as_str(), "read-only" | "plan") {
        push_abs(&start.cwd);
        for extra in writable_extra {
            push_abs(extra);
        }
        return (!roots.is_empty())
            .then(|| json!({"type": "workspaceWrite", "writableRoots": roots}));
    }
    None
}
