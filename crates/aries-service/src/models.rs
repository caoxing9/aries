//! The models each agent offers, and the one it starts on, read from
//! what its CLI keeps on this host:
//!
//! - Claude Code: its catalog cache (`<config>/cache/model-catalog/*-cc.json`,
//!   the list `/model` shows) and its `settings.json` (`model`,
//!   `effortLevel`: what it starts on when told nothing). Signed in with a
//!   token of `claude setup-token` it keeps no catalog: the list is the one
//!   it answers a client with, kept in `<config>/cache/aries-models.json`.
//! - Codex: the catalog its `config.toml` names (`model_catalog_json`,
//!   a gateway's), else its own cache (`models_cache.json`), and that
//!   config's `model` and `model_reasoning_effort`.
//!
//! So a client's picker shows what the CLI's own does, and a new
//! conversation names the model and effort the CLI would have used
//! anyway. A client on this host reads the same files for itself; one
//! on a phone has only this list.

use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env, fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

pub(crate) mod watch;
pub(crate) use watch::Revision;

fn home() -> PathBuf {
    env::var_os("HOME").map(PathBuf::from).unwrap_or_default()
}

/// Where `family`'s CLI keeps its files, as the provider's settings say
/// (their `env`), else the service's environment, else its usual place.
pub(crate) fn kept(settings: &Value, variable: &str, usual: &str) -> PathBuf {
    settings
        .pointer(&format!("/env/{variable}"))
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .or_else(|| env::var_os(variable).map(PathBuf::from))
        .unwrap_or_else(|| home().join(usual))
}

/// A reasoning level's label where the catalog gives none: Codex's own
/// names for the levels it knows (`xhigh` is "Extra high", a level of
/// its own below `max`), else the id capitalized.
fn title(id: &str) -> String {
    let known = match id {
        "none" => "None",
        "minimal" => "Minimal",
        "low" => "Low",
        "medium" => "Medium",
        "high" => "High",
        "xhigh" => "Extra high",
        "max" => "Max",
        "ultra" => "Ultra",
        _ => "",
    };
    if !known.is_empty() {
        return known.to_owned();
    }
    let mut label = id.to_owned();
    if let Some(first) = label.get_mut(..1) {
        first.make_ascii_uppercase();
    }
    label
}

/// Claude Code's models from its catalog, with `settings.json`'s model
/// (a name the catalog stands a model for, or a model's own id) as the
/// default and its effort as that model's.
fn claude(catalog: &Value, settings: &Value) -> Vec<Value> {
    let config = &catalog["catalog"]["config"];
    let chosen = settings["model"]
        .as_str()
        .map(|model| model.trim_end_matches("[1m]"));
    let chosen = chosen.map(|model| {
        config["provider_alias_targets"][model]["default"]
            .as_str()
            .unwrap_or(model)
    });
    let effort = settings["effortLevel"].as_str();
    let mut models: Vec<Value> = config["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|model| {
            let id = model["id"].as_str()?;
            let options = model
                .pointer("/thinking/effort_options")
                .and_then(Value::as_array);
            let levels: Vec<&str> = options
                .into_iter()
                .flatten()
                .filter_map(|option| option["id"].as_str())
                .collect();
            // The host's own choice where this model takes it, else
            // the one Claude Code recommends.
            let level = effort.filter(|effort| levels.contains(effort)).or_else(|| {
                options
                    .into_iter()
                    .flatten()
                    .find(|option| option.pointer("/badge/message") == Some(&json!("Recommended")))
                    .and_then(|option| option["id"].as_str())
            });
            let options: Vec<Value> = options
                .into_iter()
                .flatten()
                .filter_map(|option| {
                    Some(json!({"id":option["id"].as_str()?,"label":option["name"]}))
                })
                .collect();
            Some(
                json!({"id":id,"label":model["name"],"description":model["description"],
                "isDefault":chosen == Some(id),"isSelectable":true,
                "thinkingOptions":options,"defaultThinkingOptionId":level}),
            )
        })
        .collect();
    // Nothing chosen (or something the catalog lacks): the first of the
    // list is what a picker would show first.
    if !models.iter().any(|model| model["isDefault"] == true)
        && let Some(first) = models.first_mut()
    {
        first["isDefault"] = json!(true);
    }
    models
}

/// The value of a top-level `key` of a `config.toml` (those before its
/// first table).
fn top(config: &str, key: &str) -> Option<String> {
    config
        .lines()
        .map(str::trim)
        .take_while(|line| !line.starts_with('['))
        .find_map(|line| {
            let rest = line
                .strip_prefix(key)?
                .trim_start()
                .strip_prefix('=')?
                .trim();
            let value = rest
                .split('#')
                .next()?
                .trim()
                .trim_matches('"')
                .trim_matches('\'');
            (!value.is_empty()).then(|| value.to_owned())
        })
}

/// Codex's models from its catalog, those it shows, in its order; the
/// one its config starts on is the default, with that config's effort.
fn codex(catalog: &Value, config: &str) -> Vec<Value> {
    let chosen = top(config, "model");
    let effort = top(config, "model_reasoning_effort");
    let mut shown: Vec<(i64, Value)> = catalog["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|model| {
            model["visibility"]
                .as_str()
                .is_none_or(|shown| shown == "list")
        })
        .filter_map(|model| {
            let id = model["slug"].as_str()?;
            let listed: Vec<&Value> = model["supported_reasoning_levels"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|level| level["effort"].is_string())
                .collect();
            let levels: Vec<&str> = listed
                .iter()
                .filter_map(|level| level["effort"].as_str())
                .collect();
            let starts = chosen.as_deref() == Some(id);
            let level = effort
                .as_deref()
                .filter(|effort| starts && levels.contains(effort))
                .or(model["default_reasoning_level"].as_str());
            // The catalog's line on each level, where it has one.
            let options: Vec<Value> = listed
                .iter()
                .filter_map(|level| {
                    let id = level["effort"].as_str()?;
                    let mut option = json!({"id":id,"label":title(id)});
                    if let Some(about) = level["description"]
                        .as_str()
                        .filter(|about| !about.is_empty())
                    {
                        option["description"] = json!(about);
                    }
                    Some(option)
                })
                .collect();
            // The speeds beyond the standard one this model takes (Fast,
            // Ultrafast), with its own line on each.
            let speeds: Vec<Value> = model["service_tiers"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|tier| {
                    let id = tier["id"].as_str()?;
                    Some(json!({"id":id,"label":tier["name"].as_str().unwrap_or(id),
                        "description":tier["description"].as_str().unwrap_or_default()}))
                })
                .collect();
            Some((
                model["priority"].as_i64().unwrap_or(i64::MAX),
                json!({"id":id,"label":model["display_name"].as_str().unwrap_or(id),
                    "description":model["description"],"isDefault":starts,"isSelectable":true,
                    "thinkingOptions":options,"defaultThinkingOptionId":level,"speedOptions":speeds}),
            ))
        })
        .collect();
    shown.sort_by_key(|(priority, _)| *priority);
    let mut models: Vec<Value> = shown.into_iter().map(|(_, model)| model).collect();
    // A model its config names and its catalog does not is still what
    // it starts on.
    if let Some(id) = chosen.filter(|_| !models.iter().any(|model| model["isDefault"] == true)) {
        let options: Vec<Value> = ["low", "medium", "high"]
            .iter()
            .map(|level| json!({"id":level,"label":title(level)}))
            .collect();
        models.insert(
            0,
            json!({"id":id,"label":id,"isDefault":true,"isSelectable":true,
                "thinkingOptions":options,"defaultThinkingOptionId":effort}),
        );
    }
    if !models.iter().any(|model| model["isDefault"] == true)
        && let Some(first) = models.first_mut()
    {
        first["isDefault"] = json!(true);
    }
    models
}

/// The catalog Codex reads: the one its config names (from its home
/// when not a whole path), else its own cache.
fn codex_catalog(config: &str, home_dir: &Path) -> PathBuf {
    match top(config, "model_catalog_json") {
        Some(path) if path.starts_with('/') => path.into(),
        Some(path) if path.starts_with("~/") => home().join(&path[2..]),
        Some(path) => home_dir.join(path),
        None => home_dir.join("models_cache.json"),
    }
}

fn claude_catalogs(dir: &Path) -> impl Iterator<Item = PathBuf> {
    fs::read_dir(dir.join("cache").join("model-catalog"))
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().ends_with("-cc.json"))
        .map(|entry| entry.path())
}

/// Claude Code's variables, as its process has them: its `settings.json`'s
/// `env`, which it puts over what it was started with, else the provider's,
/// else the service's. An empty one is none.
pub(crate) fn claude_env(settings: &Value) -> impl Fn(&str) -> Option<String> {
    let own = read(kept(settings, "CLAUDE_CONFIG_DIR", ".claude").join("settings.json"));
    move |name| {
        [&own, settings]
            .into_iter()
            .filter_map(|from| from["env"][name].as_str().map(str::to_owned))
            .chain(env::var(name).ok())
            .map(|value| value.trim().to_owned())
            .find(|value| !value.is_empty())
    }
}

/// What the user's Claude Code settings say of how it signs in and reaches
/// its model: for a session started without them (`borrow`).
pub(crate) fn claude_sign_in(settings: &Value) -> Value {
    let own = read(kept(settings, "CLAUDE_CONFIG_DIR", ".claude").join("settings.json"));
    let mut out = json!({});
    for key in [
        "env",
        "apiKeyHelper",
        "awsAuthRefresh",
        "awsCredentialExport",
        "gcpAuthRefresh",
        "forceLoginMethod",
        "forceLoginOrgUUID",
    ] {
        if !own[key].is_null() {
            out[key] = own[key].clone();
        }
    }
    out
}

/// The token of `claude setup-token` Claude Code runs on, if it does: given
/// as a variable, it goes before the sign-in kept on the host, and after an
/// API key. It may ask a model and nothing else: neither the account's
/// catalog nor its usage.
pub(crate) fn claude_token(settings: &Value) -> Option<String> {
    let env = claude_env(settings);
    if env("ANTHROPIC_API_KEY").is_some() || env("ANTHROPIC_AUTH_TOKEN").is_some() {
        return None;
    }
    env("CLAUDE_CODE_OAUTH_TOKEN")
}

/// Where the models Claude Code answered with are kept, in its folder.
const CLAUDE_SAID: &str = "aries-models.json";

/// Keeps the `models` Claude Code answers a client's `initialize` with, as
/// a catalog of its own would say them. The first is the one it starts on
/// (`default`), listed again under its own name.
pub(crate) fn keep_claude(settings: &Value, said: &Value) -> Result<(), String> {
    let mut models: Vec<Value> = Vec::new();
    let mut aliases = serde_json::Map::new();
    for model in said.as_array().into_iter().flatten() {
        let Some(name) = model["value"].as_str() else {
            continue;
        };
        let Some(id) = model["resolvedModel"]
            .as_str()
            .or_else(|| (name != "default").then_some(name))
        else {
            continue;
        };
        if name != "default" {
            aliases.insert(name.to_owned(), json!({"default":id}));
        }
        if models.iter().any(|known| known["id"] == id) {
            continue;
        }
        // "Opus 5.6 · For complex work", under the name "Opus".
        let description = model["description"].as_str().unwrap_or_default();
        let (label, description) = description
            .split_once(" · ")
            .unwrap_or((model["displayName"].as_str().unwrap_or(id), description));
        let efforts: Vec<Value> = model["supportedEffortLevels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(|level| json!({"id":level,"name":title(level)}))
            .collect();
        models.push(json!({"id":id,"name":label,"description":description,
            "thinking":{"effort_options":efforts}}));
    }
    if models.is_empty() {
        return Err("Claude Code named no models".to_owned());
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |now| now.as_millis() as u64);
    let catalog = json!({"fetchedAt":now,
        "catalog":{"config":{"models":models,"provider_alias_targets":aliases}}});
    let folder = kept(settings, "CLAUDE_CONFIG_DIR", ".claude").join("cache");
    fs::create_dir_all(&folder)
        .and_then(|()| crate::state::write(&folder, CLAUDE_SAID, catalog.to_string().as_bytes()))
        .map_err(|error| error.to_string())
}

/// The catalog fetched last, of those kept.
fn claude_catalog(dir: &Path) -> Value {
    claude_catalogs(dir)
        .map(read)
        .max_by_key(|catalog| catalog["fetchedAt"].as_u64().unwrap_or(0))
        .unwrap_or(Value::Null)
}

/// When Claude Code last fetched its catalog, in milliseconds since the
/// epoch (0: it has none).
pub(crate) fn claude_fetched(settings: &Value) -> u64 {
    let dir = kept(settings, "CLAUDE_CONFIG_DIR", ".claude");
    let catalog = if claude_token(settings).is_some() {
        read(dir.join("cache").join(CLAUDE_SAID))
    } else {
        claude_catalog(&dir)
    };
    catalog["fetchedAt"].as_u64().unwrap_or(0)
}

/// Marks Claude Code's catalogs as gone stale, so the next process of it
/// fetches them anew: it keeps one for about an hour, whatever came out
/// since. The models stay listed till then. One without the mark (another
/// version's format) is left as it is.
pub(crate) fn expire_claude(settings: &Value) {
    let dir = kept(settings, "CLAUDE_CONFIG_DIR", ".claude");
    for path in claude_catalogs(&dir) {
        let mut catalog = read(path.clone());
        if !catalog["staleAt"].is_number() {
            continue;
        }
        catalog["staleAt"] = json!(0);
        if let (Some(folder), Some(name)) = (
            path.parent(),
            path.file_name().and_then(|name| name.to_str()),
        ) {
            let _ = crate::state::write(folder, name, catalog.to_string().as_bytes());
        }
    }
}

fn read(path: PathBuf) -> Value {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or(Value::Null)
}

struct CachedCodex {
    config_rev: Revision,
    catalog_path: PathBuf,
    catalog_rev: Revision,
    catalog: Value,
    config: String,
    speeds: Option<(Vec<Value>, String)>,
}

static CODEX_CACHE: Mutex<Option<HashMap<PathBuf, Arc<CachedCodex>>>> = Mutex::new(None);
const MAX_CODEX_CACHE_ENTRIES: usize = 32;

/// Codex's catalog and config here, cached by `(config.toml, catalog)` file revisions
/// so batch enrichment never re-reads or re-parses `models_cache.json` repeatedly.
fn codex_here_cached(settings: &Value) -> Arc<CachedCodex> {
    let dir = kept(settings, "CODEX_HOME", ".codex");
    let config_path = dir.join("config.toml");
    let config_rev = Revision::read(config_path.clone());
    {
        let guard = CODEX_CACHE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = guard.as_ref().and_then(|map| map.get(&dir))
            && entry.config_rev == config_rev
            && entry.catalog_rev.current()
        {
            return Arc::clone(entry);
        }
    }
    let config = fs::read_to_string(&config_path).unwrap_or_default();
    let catalog_path = codex_catalog(&config, &dir);
    let catalog_rev = Revision::read(catalog_path.clone());
    let catalog = read(catalog_path.clone());
    let speeds = codex_speeds_in(&catalog, &config);
    let entry = Arc::new(CachedCodex {
        config_rev,
        catalog_path,
        catalog_rev,
        catalog,
        config,
        speeds,
    });
    let mut guard = CODEX_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    if map.len() >= MAX_CODEX_CACHE_ENTRIES && !map.contains_key(&dir) {
        map.clear();
    }
    map.insert(dir, Arc::clone(&entry));
    entry
}

/// Returns Codex's `(config.toml, catalog)` paths using the mtime-keyed cache
/// so periodic watches avoid re-reading `config.toml` when its mtime is unchanged.
pub(crate) fn codex_watch_paths(settings: &Value) -> [PathBuf; 2] {
    let dir = kept(settings, "CODEX_HOME", ".codex");
    let config_path = dir.join("config.toml");
    let cached = codex_here_cached(settings);
    [config_path, cached.catalog_path.clone()]
}

/// The speeds Codex here offers beyond its standard one (Fast is
/// `priority`, Ultrafast `ultrafast`), as any model of its catalog has
/// them — `None` if none does — and the one its config starts on
/// (`default` for the standard one).
pub(crate) fn codex_speeds(settings: &Value) -> Option<(Vec<Value>, String)> {
    codex_here_cached(settings).speeds.clone()
}

fn codex_speeds_in(catalog: &Value, config: &str) -> Option<(Vec<Value>, String)> {
    let mut speeds: Vec<Value> = Vec::new();
    for tier in catalog["models"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|model| model["service_tiers"].as_array().into_iter().flatten())
    {
        let Some(id) = tier["id"].as_str() else {
            continue;
        };
        let about = tier["description"].as_str().unwrap_or_default();
        match speeds.iter_mut().find(|speed| speed["id"] == id) {
            // Each model says its own (1.5x, 2x): where they differ, none is said.
            Some(speed) if speed["description"] != about => speed["description"] = json!(""),
            Some(_) => {}
            None => speeds.push(json!({"id":id,"label":tier["name"].as_str().unwrap_or(id),
                "description":about})),
        }
    }
    if speeds.is_empty() {
        return None;
    }
    let configured = match top(config, "service_tier").as_deref() {
        Some("fast") => "priority".to_owned(),
        Some(tier) if speeds.iter().any(|speed| speed["id"] == tier) => tier.to_owned(),
        _ => "default".to_owned(),
    };
    Some((speeds, configured))
}

/// The speeds `model` takes in Codex's catalog here; `None` if the
/// catalog does not have it.
pub(crate) fn codex_model_speeds(settings: &Value, model: &str) -> Option<Vec<String>> {
    codex_model_speeds_in(&codex_here_cached(settings).catalog, model)
}

fn codex_model_speeds_in(catalog: &Value, model: &str) -> Option<Vec<String>> {
    let found = catalog["models"]
        .as_array()?
        .iter()
        .find(|listed| listed["slug"] == model)?;
    Some(
        found["service_tiers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|tier| tier["id"].as_str().map(str::to_owned))
            .collect(),
    )
}

/// The models of a provider of `family`, as its CLI lists them on this
/// host: none if the CLI keeps no list here yet.
pub fn list(family: &str, settings: &Value) -> Vec<Value> {
    if family == "grok" {
        return crate::provider::grok::models(settings);
    }
    if family == "dsh" {
        return crate::provider::dsh::models(settings);
    }
    if family == "antigravity" {
        // Those its account offered the last session it opened.
        return crate::provider::antigravity::models(settings);
    }
    if family == "gemini" {
        return gemini(&read(
            kept(settings, "GEMINI_CLI_HOME", ".gemini").join("settings.json"),
        ));
    }
    if family == "codex" {
        let cached = codex_here_cached(settings);
        return codex(&cached.catalog, &cached.config);
    }
    let dir = kept(settings, "CLAUDE_CONFIG_DIR", ".claude");
    let own = read(dir.join("settings.json"));
    if claude_token(settings).is_some() {
        let said = claude(&read(dir.join("cache").join(CLAUDE_SAID)), &own);
        if !said.is_empty() {
            return said;
        }
    }
    claude(&claude_catalog(&dir), &own)
}

/// Gemini CLI's models, as its sessions offer them (it lists them only to
/// a session it has opened): "Auto" lets it choose. The one its settings
/// name (`model.name`) is the default, and is listed if it is not here.
fn gemini(settings: &Value) -> Vec<Value> {
    let named = settings
        .pointer("/model/name")
        .or_else(|| settings.get("model").filter(|model| model.is_string()))
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty());
    let mut models: Vec<(String, String)> = [
        ("auto", "Auto"),
        ("gemini-3.1-pro-preview", "Gemini 3.1 Pro"),
        ("gemini-3.8-flash", "Gemini 3.8 Flash"),
        ("gemini-3-flash-preview", "Gemini 3 Flash"),
        ("gemini-2.5-pro", "Gemini 2.5 Pro"),
        ("gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite"),
    ]
    .into_iter()
    .map(|(id, label)| (id.to_owned(), label.to_owned()))
    .collect();
    if let Some(named) = named
        && !models.iter().any(|(id, _)| id == named)
    {
        models.insert(1, (named.to_owned(), named.to_owned()));
    }
    let default = named.unwrap_or("auto");
    models
        .into_iter()
        .map(|(id, label)| json!({"id":id,"label":label,"isDefault":id == default,"thinkingOptions":[]}))
        .collect()
}

/// What a session brought in from its CLI goes on with: the model it ran on
/// last (`said_model`, `history::last_choice`) where its agent still offers it
/// (a dated id, `claude-sonnet-4-5-20250929`, as its undated one), with the
/// effort it ran on where that model takes it. Else the model and effort
/// `asked` for: a client's own default for new conversations.
pub fn kept_choice(
    said_model: Option<String>,
    said_effort: Option<String>,
    offered: &[Value],
    asked: (Option<String>, Option<String>),
) -> (Option<String>, Option<String>) {
    let listed = |id: &str| offered.iter().find(|model| model["id"] == id);
    let model = said_model.and_then(|id| {
        // Nothing offered to hold it to (the CLI's list not kept here): the CLI knows its own models.
        if offered.is_empty() || listed(&id).is_some() {
            return Some(id);
        }
        id.rsplit_once('-')
            .filter(|(_, date)| date.len() == 8 && date.bytes().all(|b| b.is_ascii_digit()))
            .map(|(undated, _)| undated.to_owned())
            .filter(|undated| listed(undated).is_some())
    });
    let Some(model) = model else { return asked };
    let takes = |effort: &String| {
        offered.is_empty()
            || listed(&model).is_some_and(|listed| {
                listed["thinkingOptions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|option| option["id"] == effort.as_str())
            })
    };
    // The level asked for, only with the model it was asked for with.
    let effort = said_effort.filter(takes).or_else(|| {
        asked
            .1
            .filter(|_| asked.0.as_deref() == Some(model.as_str()))
    });
    (Some(model), effort)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_brought_in_session_goes_on_with_what_it_ran_on() {
        let offered = [
            json!({"id":"claude-opus-5-5","thinkingOptions":[{"id":"high"},{"id":"xhigh"}]}),
            json!({"id":"claude-sonnet-4-5","thinkingOptions":[{"id":"low"},{"id":"high"}]}),
            json!({"id":"claude-haiku-4-5","thinkingOptions":[]}),
        ];
        let s = |text: &str| Some(text.to_owned());
        let asked = || (s("claude-sonnet-4-5"), s("low"));
        // Its own model and effort, over the default asked for.
        assert_eq!(
            kept_choice(s("claude-opus-5-5"), s("xhigh"), &offered, asked()),
            (s("claude-opus-5-5"), s("xhigh"))
        );
        // A dated id, as the undated one listed; an effort that model does not take: the one asked for, with its model.
        assert_eq!(
            kept_choice(s("claude-sonnet-4-5-20250929"), s("max"), &offered, asked()),
            (s("claude-sonnet-4-5"), s("low"))
        );
        // Its model, without an effort said or one the model takes: none (the CLI's own for it).
        assert_eq!(
            kept_choice(s("claude-opus-5-5"), None, &offered, asked()),
            (s("claude-opus-5-5"), None)
        );
        assert_eq!(
            kept_choice(s("claude-haiku-4-5"), s("high"), &offered, asked()),
            (s("claude-haiku-4-5"), None)
        );
        // A model no longer offered, or none said: what was asked for.
        assert_eq!(
            kept_choice(s("claude-opus-3"), s("high"), &offered, asked()),
            asked()
        );
        assert_eq!(kept_choice(None, s("high"), &offered, asked()), asked());
        assert_eq!(
            kept_choice(None, None, &offered, (None, None)),
            (None, None)
        );
        // No list kept here: the CLI's own ids as they are.
        assert_eq!(
            kept_choice(s("claude-opus-5-5"), s("xhigh"), &[], asked()),
            (s("claude-opus-5-5"), s("xhigh"))
        );
    }

    fn ids(models: &[Value], key: &str) -> Vec<Value> {
        models.iter().map(|model| model[key].clone()).collect()
    }

    #[test]
    fn gemini_starts_on_the_model_its_settings_name() {
        let models = gemini(&json!({"model":{"name":"gemini-2.5-pro"}}));
        let default: Vec<_> = models
            .iter()
            .filter(|m| m["isDefault"] == true)
            .map(|m| m["id"].clone())
            .collect();
        assert_eq!(default, [json!("gemini-2.5-pro")]);
        // One it does not know is listed, second after Auto.
        let named = gemini(&json!({"model":{"name":"gemini-9-ultra"}}));
        assert_eq!(named[1]["id"], "gemini-9-ultra");
        // None named: Auto.
        assert_eq!(gemini(&Value::Null)[0]["isDefault"], true);
    }

    #[test]
    fn claude_code_starts_on_what_its_settings_name() {
        let catalog = json!({"catalog":{"config":{
            "provider_alias_targets":{"fable":{"default":"claude-fable-5-2"}},
            "models":[
                {"id":"claude-opus-5-5","name":"Opus 5.5","thinking":{"effort_options":[
                    {"id":"low","name":"Low"},{"id":"medium","name":"Medium","badge":{"message":"Recommended"}}]}},
                {"id":"claude-fable-5-2","name":"Fable 5.2","thinking":{"effort_options":[
                    {"id":"medium","name":"Medium","badge":{"message":"Recommended"}},{"id":"high","name":"High"}]}},
                {"id":"claude-haiku-4-5","name":"Haiku 4.5","thinking":{}}]}}});
        let models = claude(&catalog, &json!({"model":"fable","effortLevel":"high"}));
        assert_eq!(ids(&models, "isDefault"), [false, true, false]);
        // Its effort where the model takes it, the recommended one where not.
        assert_eq!(
            ids(&models, "defaultThinkingOptionId"),
            [json!("medium"), json!("high"), Value::Null]
        );
        assert_eq!(models[1]["label"], "Fable 5.2");
        assert_eq!(
            models[0]["thinkingOptions"][1],
            json!({"id":"medium","label":"Medium"})
        );
        // Told nothing, or a model the catalog lacks: the first.
        assert_eq!(
            ids(&claude(&catalog, &Value::Null), "isDefault"),
            [true, false, false]
        );
        assert_eq!(
            ids(
                &claude(&catalog, &json!({"model":"claude-opus-5-5[1m]"})),
                "isDefault"
            ),
            [true, false, false]
        );
        assert!(claude(&Value::Null, &Value::Null).is_empty());
    }

    #[test]
    fn codex_offers_the_speeds_its_catalog_has() {
        let catalog = json!({"models":[
            {"slug":"a","service_tiers":[{"id":"priority","name":"Fast","description":"2x speed"}]},
            {"slug":"b","service_tiers":[{"id":"priority","name":"Fast","description":"1.5x speed"},
                {"id":"ultrafast","name":"Ultrafast","description":"Fastest"}]},
            {"slug":"c"}]});
        let (speeds, configured) = codex_speeds_in(&catalog, "").unwrap();
        assert_eq!(
            speeds,
            [
                json!({"id":"priority","label":"Fast","description":""}),
                json!({"id":"ultrafast","label":"Ultrafast","description":"Fastest"})
            ]
        );
        assert_eq!(configured, "default");
        let starts = |config: &str| codex_speeds_in(&catalog, config).unwrap().1;
        assert_eq!(starts("service_tier = \"fast\"\n"), "priority");
        assert_eq!(starts("service_tier = \"ultrafast\"\n"), "ultrafast");
        assert_eq!(starts("service_tier = \"flex\"\n"), "default");
        assert_eq!(codex_speeds_in(&json!({"models":[{"slug":"c"}]}), ""), None);
        assert_eq!(
            codex_model_speeds_in(&catalog, "b").unwrap(),
            ["priority", "ultrafast"]
        );
        assert_eq!(
            codex_model_speeds_in(&catalog, "c").unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(codex_model_speeds_in(&catalog, "other"), None);
    }

    #[test]
    fn codex_starts_on_what_its_config_names() {
        let catalog = json!({"models":[
            {"slug":"b","display_name":"B","priority":2,"default_reasoning_level":"medium",
                "supported_reasoning_levels":[{"effort":"low","description":""},{"effort":"medium"},
                    {"effort":"xhigh","description":"Extra high reasoning depth"}]},
            {"slug":"hidden","visibility":"hide","priority":0},
            {"slug":"a","priority":1,"default_reasoning_level":"low","supported_reasoning_levels":[{"effort":"low"}]}]});
        let config = "model = \"b\" # chosen\nmodel_reasoning_effort = \"xhigh\"\n[profiles.x]\nmodel = \"other\"\n";
        let models = codex(&catalog, config);
        assert_eq!(ids(&models, "id"), ["a", "b"]);
        assert_eq!(ids(&models, "isDefault"), [false, true]);
        assert_eq!(ids(&models, "defaultThinkingOptionId"), ["low", "xhigh"]);
        assert_eq!(
            models[1]["thinkingOptions"][2],
            json!({"id":"xhigh","label":"Extra high","description":"Extra high reasoning depth"})
        );
        assert_eq!(
            models[1]["thinkingOptions"][0],
            json!({"id":"low","label":"Low"})
        );
        // One its catalog lacks is listed first, as what it starts on.
        let elsewhere = codex(&catalog, "model = \"deepseek\"\n");
        assert_eq!(
            (
                elsewhere[0]["id"].clone(),
                elsewhere[0]["isDefault"].clone()
            ),
            (json!("deepseek"), json!(true))
        );
        assert_eq!(ids(&codex(&catalog, ""), "isDefault"), [true, false]);
        assert_eq!(
            codex_catalog("model_catalog_json = \"mine.json\"", Path::new("/h")),
            Path::new("/h/mine.json")
        );
        assert_eq!(
            codex_catalog("", Path::new("/h")),
            Path::new("/h/models_cache.json")
        );
    }

    #[test]
    fn codex_speeds_cache_serves_hits_and_invalidates_on_file_update() {
        let dir = tempfile::tempdir().unwrap();
        let settings = json!({"env": {"CODEX_HOME": dir.path().display().to_string()}});
        let catalog_v1 = json!({"models": [
            {"slug": "m1", "service_tiers": [{"id": "priority", "name": "Fast", "description": "2x"}]}
        ]});
        fs::write(dir.path().join("models_cache.json"), catalog_v1.to_string()).unwrap();
        fs::write(dir.path().join("config.toml"), "service_tier = \"fast\"\n").unwrap();

        let (speeds1, tier1) = codex_speeds(&settings).unwrap();
        assert_eq!(speeds1.len(), 1);
        assert_eq!(tier1, "priority");

        // Second call hits cache and returns identical data.
        let (speeds2, tier2) = codex_speeds(&settings).unwrap();
        assert_eq!(speeds2, speeds1);
        assert_eq!(tier2, "priority");

        // Updating `config.toml` and `models_cache.json` invalidates the mtime/size-keyed cache.
        let catalog_v2 = json!({"models": [
            {"slug": "m1", "service_tiers": [
                {"id": "priority", "name": "Fast", "description": "2x"},
                {"id": "ultrafast", "name": "Ultrafast", "description": "4x"}
            ]}
        ]});
        fs::write(dir.path().join("models_cache.json"), catalog_v2.to_string()).unwrap();
        fs::write(
            dir.path().join("config.toml"),
            "service_tier = \"ultrafast\"\n",
        )
        .unwrap();

        let (speeds3, tier3) = codex_speeds(&settings).unwrap();
        assert_eq!(speeds3.len(), 2);
        assert_eq!(tier3, "ultrafast");
    }
}
