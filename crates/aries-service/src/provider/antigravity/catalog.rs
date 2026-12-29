use super::super::Process;
use super::ephemeral::EphemeralAcp;
use super::profile::{APP_DATA, NOT_SIGNED_IN, PLAN_FILE, auth_status, home, needs_sign_in};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    io,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

#[derive(Clone, Default)]
pub(super) struct Choice {
    pub(super) id: String,
    pub(super) current: String,
    pub(super) values: Vec<(String, String)>,
}

impl Choice {
    pub(super) fn of(opened: &Value, category: &str) -> Option<Choice> {
        let option = opened["configOptions"].as_array()?.iter().find(|option| {
            let id = option["id"]
                .as_str()
                .or_else(|| option["configId"].as_str());
            option["category"] == category || id == Some(category)
        })?;
        let mut values = Vec::new();
        for entry in option["options"].as_array().into_iter().flatten() {
            if let Some(value) = entry["value"].as_str() {
                let name = entry["name"].as_str().unwrap_or(value).to_owned();
                values.push((value.to_owned(), name));
            } else if let Some(group) = entry["options"].as_array() {
                for choice in group {
                    if let Some(value) = choice["value"].as_str() {
                        let name = choice["name"].as_str().unwrap_or(value).to_owned();
                        values.push((value.to_owned(), name));
                    }
                }
            }
        }
        Some(Choice {
            id: option["id"]
                .as_str()
                .or_else(|| option["configId"].as_str())?
                .to_owned(),
            current: option["currentValue"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            values,
        })
    }
}

fn set_levels(model: &mut Value, level: &Choice) {
    model["thinkingOptions"] = level
        .values
        .iter()
        .map(|(id, label)| json!({"id": id, "label": label}))
        .collect();
    model["defaultThinkingOptionId"] = json!(
        level
            .values
            .iter()
            .find(|(id, _)| id == &level.current)
            .map(|(id, _)| id)
    );
}

pub(super) fn offered_models_from_choices(
    choices: &[(String, String)],
    current: &str,
    level: Option<&Choice>,
) -> Vec<Value> {
    choices
        .iter()
        .map(|(id, label)| {
            let mut model =
                json!({"id": id, "label": label, "isDefault": id == current, "isSelectable": true});
            if id == current
                && let Some(level) = level
            {
                set_levels(&mut model, level);
            }
            model
        })
        .collect()
}

pub(super) fn offered_models(opened: &Value) -> Vec<Value> {
    let level = Choice::of(opened, "thought_level").unwrap_or_default();
    let (choices, current) = match Choice::of(opened, "model") {
        Some(choice) => (choice.values, choice.current),
        None => (
            opened["models"]["availableModels"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|model| {
                    let id = model["modelId"].as_str()?.to_owned();
                    let name = model["name"].as_str().unwrap_or(&id).to_owned();
                    Some((id, name))
                })
                .collect(),
            opened["models"]["currentModelId"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        ),
    };
    offered_models_from_choices(&choices, &current, Some(&level))
}

pub(super) fn record_probe_options(offered: &mut [Value], options: &Value) {
    let level = Choice::of(options, "thought_level");
    if options["sessionUpdate"] == "config_option_update" && level.is_none() {
        return;
    }
    if let Some(choice) = Choice::of(options, "model")
        && let Some(model) = offered
            .iter_mut()
            .find(|model| model["id"] == choice.current && model["isDefault"] != true)
    {
        set_levels(model, &level.unwrap_or_default());
    }
}

pub(super) async fn probe_levels(
    acp: &mut EphemeralAcp,
    session: &str,
    choice: &Choice,
    offered: &mut [Value],
) -> io::Result<()> {
    if offered.len() < 2 || !offered.iter().any(|model| model["isDefault"] == true) {
        return Ok(());
    }
    let select = |model: &str| json!({"sessionId": session, "configId": choice.id, "value": model});
    let record_update = |models: &mut [Value], params: &Value| {
        if params["sessionId"] == session
            && params["update"]["sessionUpdate"] == "config_option_update"
        {
            record_probe_options(models, &params["update"]);
        }
    };
    let mut incomplete = false;
    let survey = async {
        for (model, _) in &choice.values {
            if model == &choice.current {
                continue;
            }
            let id = acp
                .send_request("session/set_config_option", select(model))
                .await?;
            let answer = acp.answer_with_updates(id, |params| {
                record_update(offered, params);
            });
            match tokio::time::timeout(Duration::from_secs(3), answer).await {
                Ok(Ok(Ok(result))) => {
                    if let Some(selected) = Choice::of(&result, "model") {
                        if selected.current == *model {
                            record_probe_options(offered, &result);
                        } else {
                            incomplete = true;
                        }
                    }
                }
                Ok(Ok(Err((-32601, _)))) => return Ok(()),
                Ok(Err(error)) => return Err(error),
                _ => incomplete = true,
            }
        }
        Ok::<_, io::Error>(())
    };
    let result = tokio::time::timeout(Duration::from_secs(15), survey).await;
    if acp.process.is_some() {
        let id = acp
            .send_request("session/set_config_option", select(&choice.current))
            .await?;
        let restored = acp.answer_with_updates(id, |params| {
            record_update(offered, params);
        });
        let _ = tokio::time::timeout(Duration::from_secs(2), restored).await;
    }
    result??;
    if incomplete
        || offered
            .iter()
            .any(|model| model["thinkingOptions"].is_null())
    {
        return Err(io::Error::other(
            "Antigravity could not confirm all model options",
        ));
    }
    Ok(())
}

pub(super) fn save_models(
    home: &Path,
    mut offered: Vec<Value>,
    keep_default: bool,
    process: Option<&Process>,
) -> io::Result<bool> {
    if offered.is_empty() || process.is_some_and(|process| !process.current()) {
        return Err(io::Error::other(
            "Antigravity did not return a current model list",
        ));
    }
    let dir = home.join(APP_DATA);
    let previous = std::fs::read(dir.join("aries-models.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Vec<Value>>(&bytes).ok())
        .unwrap_or_default();
    let default = previous
        .iter()
        .find(|model| keep_default && model["isDefault"] == true)
        .filter(|known| offered.iter().any(|model| model["id"] == known["id"]));
    for model in &mut offered {
        if let Some(default) = default {
            model["isDefault"] = json!(model["id"] == default["id"]);
        }
        let known = previous.iter().find(|known| known["id"] == model["id"]);
        if model["thinkingOptions"].is_null() {
            model["thinkingOptions"] = known
                .map(|known| known["thinkingOptions"].clone())
                .unwrap_or_else(|| json!([]));
            model["defaultThinkingOptionId"] = known
                .map(|known| known["defaultThinkingOptionId"].clone())
                .unwrap_or_default();
        } else if keep_default
            && let Some(level) = known.and_then(|known| known["defaultThinkingOptionId"].as_str())
            && model["thinkingOptions"]
                .as_array()
                .is_some_and(|options| options.iter().any(|option| option["id"] == level))
        {
            model["defaultThinkingOptionId"] = json!(level);
        }
    }
    if previous == offered {
        return Ok(false);
    }
    crate::state::write(&dir, "aries-models.json", &serde_json::to_vec(&offered)?)?;
    Ok(true)
}

pub(super) const COMMANDS: [(&str, &str); 7] = [
    ("model", "Choose the model and its reasoning"),
    (
        "permissions",
        "Choose what Antigravity may do without asking",
    ),
    ("mcp", "Manage MCP servers"),
    ("new", "Start a new conversation"),
    ("resume", "Open an earlier conversation"),
    ("status", "Show the model, the mode and the computer"),
    ("memory", "Edit the project's AGENTS.md"),
];

pub(super) fn acp_commands(update: &Value) -> Option<Value> {
    super::super::acp::wire::normalize_commands(update, &COMMANDS)
}

pub(super) fn default_commands() -> Value {
    Value::Array(
        COMMANDS
            .iter()
            .map(|(name, description)| json!({"name": name, "description": description}))
            .collect(),
    )
}

pub async fn commands(
    settings: &Value,
    cwd: &str,
    outdated: &crate::models::watch::Outdated,
) -> io::Result<Value> {
    if auth_status(settings)["authStatus"] == "unauthenticated" {
        return Err(io::Error::other(NOT_SIGNED_IN));
    }
    let asking = async {
        let mut found: Option<Value> = None;
        let (mut acp, _) =
            EphemeralAcp::start(settings, cwd, None, Duration::from_secs(30)).await?;
        acp.fail_on_sign_in_link();
        acp.authenticate().await?.map_err(|(code, said)| {
            io::Error::other(if needs_sign_in(code, &said) {
                NOT_SIGNED_IN.to_owned()
            } else {
                said
            })
        })?;
        let opened = acp
            .request_with_updates(
                "session/new",
                json!({"cwd": cwd, "mcpServers": []}),
                |params| {
                    let update = &params["update"];
                    if update["sessionUpdate"] == "available_commands_update"
                        && let Some(list) = acp_commands(update)
                    {
                        found = Some(list);
                    }
                },
            )
            .await?
            .map_err(|(code, said)| {
                io::Error::other(if needs_sign_in(code, &said) {
                    NOT_SIGNED_IN.to_owned()
                } else {
                    said
                })
            })?;
        if found.is_none() {
            let _ = tokio::time::timeout(Duration::from_secs(3), async {
                while let Some(line) = super::super::line(&mut acp.process).await {
                    let Ok(message) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    if message["method"] == "session/update" {
                        let update = &message["params"]["update"];
                        if update["sessionUpdate"] == "available_commands_update"
                            && let Some(list) = acp_commands(update)
                        {
                            found = Some(list);
                            break;
                        }
                    }
                }
            })
            .await;
        }
        if let Some(sid) = opened["sessionId"].as_str().filter(|s| !s.is_empty()) {
            acp.close_session(sid).await;
        }
        if !outdated.get() {
            let _ = save_models(
                &acp.home,
                offered_models(&opened),
                false,
                acp.process.as_ref(),
            );
            save_plan(&acp.home, &opened, true, acp.process.as_ref());
        }
        Ok(found.unwrap_or_else(default_commands))
    };
    tokio::time::timeout(Duration::from_secs(30), asking)
        .await
        .map_err(|_| io::Error::other("Antigravity did not list commands in time"))?
}

pub(crate) fn models(settings: &Value) -> Vec<Value> {
    home(settings)
        .and_then(|home| std::fs::read(home.join(APP_DATA).join("aries-models.json")).ok())
        .and_then(|bytes| serde_json::from_slice::<Vec<Value>>(&bytes).ok())
        .unwrap_or_default()
}

pub(super) fn offered_plan(opened: &Value) -> Option<Value> {
    let tier = &opened["_meta"]["antigravity"]["tier"];
    let text = |key: &str| {
        tier[key]
            .as_str()
            .map(str::trim)
            .filter(|text| !text.is_empty())
    };
    let mut plan = json!({"name": text("name")?});
    if let Some(id) = text("id") {
        plan["id"] = json!(id);
    }
    if let Some(link) = text("upgradeUri").filter(|link| link.starts_with("https://")) {
        plan["upgradeUri"] = json!(link);
    }
    Some(plan)
}

pub(super) fn save_plan(home: &Path, opened: &Value, new: bool, process: Option<&Process>) -> bool {
    if process.is_some_and(|process| !process.current()) {
        return false;
    }
    let told = offered_plan(opened);
    if (told.is_none() && !new) || told == plan_in(home) {
        return false;
    }
    let dir = home.join(APP_DATA);
    match told {
        Some(plan) => serde_json::to_vec(&plan)
            .is_ok_and(|bytes| crate::state::write(&dir, PLAN_FILE, &bytes).is_ok()),
        None => std::fs::remove_file(dir.join(PLAN_FILE)).is_ok(),
    }
}

pub(super) fn plan_in(home: &Path) -> Option<Value> {
    std::fs::read(home.join(APP_DATA).join(PLAN_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .filter(|plan| plan["name"].is_string())
}

pub(crate) fn plan(settings: &Value) -> Option<Value> {
    home(settings).and_then(|home| plan_in(&home))
}

type DiscoveredAgentsCache = HashMap<Vec<PathBuf>, (Vec<crate::models::Revision>, Vec<String>)>;

static DISCOVERED_AGENTS_CACHE: Mutex<Option<DiscoveredAgentsCache>> = Mutex::new(None);
const MAX_DISCOVERED_AGENTS_CACHE: usize = 64;

pub(crate) fn discover_agents(settings: &Value, cwd: Option<&str>) -> Vec<String> {
    let mut dirs = Vec::new();
    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let root = Path::new(dir);
        dirs.push(root.join(".gemini").join("agents"));
        dirs.push(root.join(".antigravity").join("agents"));
    }
    if let Some(profile) = home(settings) {
        dirs.push(profile.join("config").join("agents"));
        dirs.push(profile.join("agents"));
    }
    if let Some(user_home) = std::env::var_os("HOME") {
        let user_gemini = PathBuf::from(user_home).join(".gemini");
        dirs.push(user_gemini.join("config").join("agents"));
        dirs.push(user_gemini.join("agents"));
    }
    let revs: Vec<crate::models::Revision> = dirs
        .iter()
        .map(|d| crate::models::Revision::read(d.clone()))
        .collect();
    {
        let guard = DISCOVERED_AGENTS_CACHE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((cached_revs, cached_names)) = guard.as_ref().and_then(|m| m.get(&dirs))
            && *cached_revs == revs
        {
            return cached_names.clone();
        }
    }
    let mut names = Vec::new();
    let mut seen = HashSet::new();
    for dir in &dirs {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase);
            if !matches!(ext.as_deref(), Some("md" | "json" | "yaml" | "yml")) {
                continue;
            }
            let Some(stem) = path
                .file_stem()
                .and_then(|s| s.to_str())
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty()
                        && !s.starts_with('.')
                        && !s.eq_ignore_ascii_case("readme")
                        && !s.eq_ignore_ascii_case("default")
                })
            else {
                continue;
            };
            if seen.insert(stem.to_ascii_lowercase()) {
                names.push(stem.to_owned());
            }
        }
    }
    names.sort_by_key(|a| a.to_ascii_lowercase());
    {
        let mut guard = DISCOVERED_AGENTS_CACHE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        if map.len() >= MAX_DISCOVERED_AGENTS_CACHE && !map.contains_key(&dirs) {
            map.clear();
        }
        map.insert(dirs, (revs, names.clone()));
    }
    names
}

pub(crate) fn features_with_agents(mut agents: Vec<String>, values: &Value) -> Vec<Value> {
    let mut out = vec![json!({
        "id": "sandbox",
        "label": "Sandbox",
        "description": "Run terminal commands inside Antigravity's sandbox (--sandbox)",
        "type": "toggle",
        "value": values["sandbox"] == true,
        "options": [],
    })];
    let current_agent = values["agent"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "default");
    if let Some(current) = current_agent
        && !agents.iter().any(|a| a == current)
    {
        agents.push(current.to_owned());
        agents.sort_by_key(|a| a.to_ascii_lowercase());
    }
    if !agents.is_empty() {
        let mut options = vec![json!({"id": "default", "label": "Default", "description": ""})];
        for name in agents {
            options.push(json!({"id": name, "label": name, "description": ""}));
        }
        out.push(json!({
            "id": "agent",
            "label": "Agent",
            "description": "Start Antigravity with a custom agent profile (--agent)",
            "type": "select",
            "value": current_agent.unwrap_or("default"),
            "options": options,
        }));
    }
    out
}

pub(crate) fn features(settings: &Value, cwd: Option<&str>, values: &Value) -> Vec<Value> {
    features_with_agents(discover_agents(settings, cwd), values)
}
