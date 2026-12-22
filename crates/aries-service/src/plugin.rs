//! Integrations and plugins: what Aries reaches, and what someone
//! else made of that, to install and to share.
//!
//! An **integration** connects one service and says nothing of what to
//! do with it: a sign-in (`setup`, `status`), what can be done there
//! (`use`, a command others call with `aries use <id> <arguments>`),
//! and what it can watch for (`triggers`, each with a name a person
//! reads and the probe behind it, which nobody has to). It is a folder
//! with `.aries-plugin/integration.json`, and the scripts that names.
//!
//! A **plugin** is what to do, packed to hand on: one automation or a
//! few, each a folder of its `automations` with an `automation.json`
//! (the trigger that starts it, an integration's, named
//! `integration/trigger`; the script that answers whoever caused a run;
//! what whoever sets it up may choose) beside `prompt.md`, what an
//! agent gets. With them it may bring skills, each a folder of its
//! `skills` with a `SKILL.md`: what the agents of its automations know
//! how to do, read when it is needed; and MCP servers, in `.mcp.json`,
//! which those agents can call. All three are as Claude Code and Codex
//! keep theirs, and none is listed in the manifest: being there is
//! enough. It names the integrations it counts on (`requires`), and may
//! bring some with it, each a folder under its `integrations`: there
//! while the plugin is, unless one of the same id is installed on its
//! own. It is a folder with `.aries-plugin/plugin.json`.
//!
//! An **automation** is neither: it is the user's, kept by the
//! schedule. It names the trigger that starts it and, if it was made
//! from a plugin, the plugin's automation it runs by; the scripts are
//! read from both each time they run, so what was updated is what runs
//! next. The prompt is the automation's own, the plugin's to begin with.
//!
//! Either kind is installed from a git address (cloned) or from a
//! folder of this computer (linked, so what its author changes is what
//! runs), under `plugins/<id>` of the service's home. What one keeps (a
//! sign-in, where it read up to) is in `plugin-data/<id>`, which an
//! update leaves alone.
//!
//! Either may ask for parameters, and where one is asked says whose it
//! is. Those of the manifest itself are its own (an app's id and
//! secret): said once on this computer, over what the manifest gives,
//! so that whoever shares it fills in what is the same for everyone.
//! Those of a trigger, or of a plugin's automation, are each
//! automation's to say (which repositories, whether to approve), kept
//! with the automation. Each reaches the scripts as
//! `ARIES_PARAM_<NAME>`, and a plugin's automation may put one in its
//! prompt: `{{name}}` (or `{{var}}`, when it gives itself another name
//! there) is its value, or the words its `prompt` gives for that value.
//!
//! A parameter has a kind, which is how a client asks for it: `text`
//! (the default), `switch` (on is `yes`, off `no`), or `multi`, some of
//! a list of choices, kept with commas between. The choices are in the
//! manifest (`options`), or said by a command when asked
//! (`optionsFrom`), a line a choice: the repositories of the account
//! signed in, say.
//!
//! A setup (a sign-in) is a command of its own, run when asked for
//! from a client: it has no terminal, so it opens what it needs to (a
//! browser) and ends when that is done. A `status` command says in a
//! line whose it is set up as, and fails while it is not.
//!
//! Some come with Aries (a `plugins` folder beside the service's own
//! program, or the one `ARIES_BUNDLED_PLUGINS` names): there without
//! being installed, and not to be removed. One installed under the same
//! id takes its place: a copy with the parameters filled in, to share.
//!
//! One can be turned off: it stays, with what it kept, and nothing of
//! it runs (its triggers start nothing, and nobody can use it) until
//! it is turned on again. And one can be removed, what it kept with
//! it: one installed goes from the disk, one that comes with Aries is
//! put away, to be brought back. Which are off and which put away is
//! in `plugins.json` of the service's home. One that comes with Aries
//! and says `"optional": true` begins put away: not there until
//! someone brings it in.
//!
//! Either may read what is left of an agent's plan (`usage`, a command
//! that prints one line of JSON: the entries it adds to
//! `provider.usage.list.response`, each as the service's own are). It
//! is asked whenever usage is, while it is there and on.
//!
//! Its own settings can be handed on: `plugin/export` writes them as
//! one line of text (its id and each value, the secret ones too:
//! whoever asks is trusted with them), and `plugin/import` takes such
//! a line and sets them here, so that a colleague has the same app's
//! id and secret without typing either. All of one goes as a file
//! (`pack.rs`): the package, what it counts on, the settings, and an
//! automation set up with it.

use crate::host::{Shared, envelope};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

/// What a folder is, by the manifest in it: in `.aries-plugin`, beside
/// where Claude Code and Codex look for theirs (`.claude-plugin`,
/// `.codex-plugin`), so that one folder can be a plugin of all three.
pub const INTEGRATION: &str = ".aries-plugin/integration.json";
pub const PLUGIN: &str = ".aries-plugin/plugin.json";
/// Where a manifest was before Aries had its name (a plugin installed here
/// then is moved by the app; one from elsewhere says so, with where it
/// goes).
const FORMER: [(&str, &str); 2] = [
    (".sophon-plugin/integration.json", INTEGRATION),
    (".sophon-plugin/plugin.json", PLUGIN),
];
/// What makes a folder of a plugin's `automations` one of them.
pub const AUTOMATION: &str = "automation.json";
/// The largest picture a card shows for one, read whole to be sent.
const LOGO_LIMIT: u64 = 256 * 1024;
/// How an integration's settings handed on begin, so that they are told
/// from an address to install from.
pub const EXPORTED: &str = "aries-integration:";

fn root(home: &Path) -> PathBuf {
    home.join("plugins")
}

/// Where the integration or plugin `id` keeps what is its own.
pub fn data(home: &Path, id: &str) -> PathBuf {
    home.join("plugin-data").join(id)
}

/// A name that is a folder's and nothing else: no path in it.
pub(crate) fn named(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && !id.starts_with('.')
        && id
            .chars()
            .all(|letter| letter.is_ascii_alphanumeric() || matches!(letter, '-' | '_' | '.'))
}

fn text(value: &Value, key: &str) -> Option<String> {
    value[key]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

/// What `list` asks to be told, each as a client asks for it and the
/// scripts are told it. `file` is the manifest it is in, to say so.
/// Optional setup/install guidance attached to a parameter: copyable commands,
/// optional install/remove button labels, and an optional `https://` docs link.
pub(crate) fn param_guide(raw: &Value) -> Option<Value> {
    let obj = raw.as_object()?;
    let commands: Vec<Value> = obj
        .get("commands")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let command = text(item, "command")?;
            let label = text(item, "label").unwrap_or_default();
            let when = text(item, "when")
                .filter(|w| matches!(w.as_str(), "missing" | "installed" | "always"));
            Some(json!({"label": label, "command": command, "when": when}))
        })
        .collect();
    let docs_url = text(raw, "docsUrl").filter(|url| url.starts_with("https://"));
    let docs_label = text(raw, "docsLabel").unwrap_or_default();
    let install_label = text(raw, "installLabel");
    let remove_label = text(raw, "removeLabel");
    if commands.is_empty()
        && docs_url.is_none()
        && install_label.is_none()
        && remove_label.is_none()
    {
        return None;
    }
    Some(json!({
        "commands": commands,
        "docsUrl": docs_url,
        "docsLabel": docs_label,
        "installLabel": install_label,
        "removeLabel": remove_label,
    }))
}

fn params(list: &Value, file: &str) -> Result<Vec<Value>, String> {
    let mut params = Vec::new();
    for param in list.as_array().into_iter().flatten() {
        let name = text(param, "name").unwrap_or_default();
        if name.is_empty()
            || !name
                .chars()
                .all(|letter| letter.is_ascii_alphanumeric() || letter == '_')
        {
            return Err(format!(
                "{file}: a parameter's name may have letters, digits and _ only"
            ));
        }
        let value = match &param["value"] {
            Value::String(value) => value.clone(),
            Value::Null => String::new(),
            Value::Bool(on) => if *on { "yes" } else { "no" }.to_owned(),
            other => other.to_string(),
        };
        let kind = param["type"]
            .as_str()
            .filter(|kind| matches!(*kind, "switch" | "multi"))
            .unwrap_or("text");
        params.push(json!({"name":name,"label":text(param, "label").unwrap_or_else(|| name.clone()),
            "hint":text(param, "hint"),"type":kind,
            "options":param["options"].as_array().map(|options| options.iter().filter_map(choice).collect::<Vec<_>>()),
            "optionsFrom":text(param, "optionsFrom"),
            "check":text(param, "check"),
            "install":text(param, "install"),
            "remove":text(param, "remove"),
            "guide":param_guide(&param["guide"]),
            // What it is called in a prompt, when that is not its own name.
            "var":text(param, "var").filter(|var| var.chars().all(|letter| letter.is_ascii_alphanumeric() || letter == '_')),
            // What a value of it puts in a prompt, where the value itself would say little.
            "prompt":param["prompt"].as_object().map(|says| says.iter()
                .filter_map(|(value, words)| Some((value.clone(), json!(words.as_str()?))))
                .collect::<serde_json::Map<String, Value>>()),
            // A switch is never missing: off is an answer.
            "secret":param["secret"] == true,"optional":param["optional"] == true || kind == "switch","value":value}));
    }
    Ok(params)
}

/// What is in `dir`, as a client lists it and an automation reads it:
/// an integration or a plugin, by the manifest there, with its fields,
/// each prompt read from its file, and where it is. One that names no
/// id has `fallback` for it.
pub(crate) fn read(dir: &Path, fallback: &str) -> Result<Value, String> {
    let (file, kind) = if dir.join(INTEGRATION).is_file() {
        (INTEGRATION, "integration")
    } else {
        (PLUGIN, "plugin")
    };
    let bytes = fs::read(dir.join(file)).map_err(|_| {
        match FORMER.iter().find(|(former, _)| dir.join(former).is_file()) {
            Some((former, now)) => format!("{former} is where a manifest was: move it to {now}"),
            None => format!("No {INTEGRATION} or {PLUGIN} in this folder"),
        }
    })?;
    let manifest: Value =
        serde_json::from_slice(&bytes).map_err(|error| format!("{file}: {error}"))?;
    let id = text(&manifest, "id").unwrap_or_else(|| fallback.to_owned());
    if !named(&id) {
        return Err(format!(
            "{file}: the id may have letters, digits, - _ and . only"
        ));
    }
    // How it is shown, in Codex's words for the same (`interface`): what
    // it is called and a line about it, when the manifest says neither
    // itself, the colour it goes by, and its picture.
    let display = &manifest["interface"];
    let mut package = json!({
        "id": id,
        "kind": kind,
        "params": params(&manifest["params"], file)?,
        "name": text(&manifest, "name").or_else(|| text(display, "displayName")).unwrap_or_else(|| id.clone()),
        "description": text(&manifest, "description").or_else(|| text(display, "shortDescription")),
        "version": text(&manifest, "version"),
        "use": text(&manifest, "use"),
        "usage": text(&manifest, "usage"),
        "optional": manifest["optional"] == true,
        "dir": dir.display().to_string(),
        "color": text(display, "brandColor").filter(|color| {
            color.len() == 7 && color.starts_with('#') && color[1..].chars().all(|digit| digit.is_ascii_hexdigit())
        }),
        "logo": text(display, "logo").and_then(|logo| pictured(dir, &logo)),
        "todoChecks": todo_checks(&manifest["todoChecks"], file)?,
        "todoActions": todo_actions(&manifest["todoActions"], file)?,
    });
    if kind == "integration" {
        package["setup"] = json!(text(&manifest, "setup"));
        package["setupLabel"] = json!(text(&manifest, "setupLabel"));
        package["status"] = json!(text(&manifest, "status"));
        // What it watches for, by name.
        let mut triggers = Vec::new();
        for trigger in manifest["triggers"].as_array().into_iter().flatten() {
            let (Some(key), Some(probe)) = (
                text(trigger, "id").filter(|key| named(key)),
                text(trigger, "probe"),
            ) else {
                return Err(format!("{file}: a trigger needs an id and a probe"));
            };
            triggers.push(
                json!({"id":key,"label":text(trigger, "label").unwrap_or_else(|| key.clone()),
                "description":text(trigger, "description"),"probe":probe,
                // How whoever caused an event is answered, when the automation
                // it started has no way of its own.
                "reply":text(trigger, "reply"),
                "everyMs":trigger["everyMs"].as_u64().filter(|every| *every > 0),
                "params":params(&trigger["params"], file)?}),
            );
        }
        package["triggers"] = json!(triggers);
        return Ok(package);
    }
    // One written before the two were told apart: said, not half read.
    if manifest.get("triggers").is_some()
        || manifest.get("automation").is_some()
        || manifest.get("setup").is_some()
        || manifest.get("status").is_some()
    {
        return Err(format!(
            "{file}: a sign-in, a status and triggers are an integration's ({INTEGRATION}); a plugin's automations are the folders of its `automations`"
        ));
    }
    // And one that lists them in the manifest, as they were before each
    // had a folder.
    if manifest.get("automations").is_some() {
        return Err(format!(
            "{file}: each automation is a folder of `automations` now, with an {AUTOMATION} in it"
        ));
    }
    let mut requires: Vec<String> = manifest["requires"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|other| named(other))
        .map(str::to_owned)
        .collect();
    let automations = automations(dir, &package, &mut requires)?;
    package["requires"] = json!(requires);
    package["automations"] = json!(automations);
    package["skills"] = json!(skills(dir));
    package["mcp"] = json!(servers(dir));
    Ok(package)
}

/// The picture `logo` names in `dir`, if it is one a card can show: a
/// file of the folder itself (no way out of it), of a kind every client
/// draws, and small enough to be sent whole.
fn pictured(dir: &Path, logo: &str) -> Option<String> {
    let inside = Path::new(logo.trim_start_matches("./"));
    if !inside
        .components()
        .all(|part| matches!(part, std::path::Component::Normal(_)))
    {
        return None;
    }
    let kind = inside.extension()?.to_str()?.to_ascii_lowercase();
    if !matches!(kind.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif") {
        return None;
    }
    let file = dir.join(inside);
    fs::metadata(&file)
        .ok()
        .filter(|found| found.is_file() && found.len() <= LOGO_LIMIT)
        .map(|_| file.display().to_string())
}

/// The automations a plugin brings: each a folder of its `automations`
/// with an `automation.json` in it (what starts it, how it answers, what
/// may be chosen) beside its prompt, `prompt.md` unless it names another
/// file there or says the words itself. As with skills, being there is
/// enough: the manifest lists none. The folder's name is the id. Its
/// commands run in the plugin's own folder, as all of a plugin's do.
fn automations(
    dir: &Path,
    plugin: &Value,
    requires: &mut Vec<String>,
) -> Result<Vec<Value>, String> {
    let mut folders: Vec<PathBuf> = fs::read_dir(dir.join("automations"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|folder| folder.join(AUTOMATION).is_file())
        .collect();
    folders.sort();
    let mut found = Vec::new();
    for folder in folders {
        let key = folder
            .file_name()
            .and_then(|key| key.to_str())
            .unwrap_or_default()
            .to_owned();
        let file = format!("automations/{key}/{AUTOMATION}");
        if !named(&key) {
            return Err(format!(
                "{file}: an automation's folder may have letters, digits, - _ and . only"
            ));
        }
        let automation: Value = fs::read(folder.join(AUTOMATION))
            .map_err(|error| error.to_string())
            .and_then(|bytes| serde_json::from_slice(&bytes).map_err(|error| error.to_string()))
            .map_err(|error| format!("{file}: {error}"))?;
        // A file of its folder, or the words themselves.
        let prompt = match text(&automation, "prompt") {
            Some(prompt) if !prompt.contains('\n') && folder.join(&prompt).is_file() => {
                fs::read_to_string(folder.join(&prompt)).unwrap_or(prompt)
            }
            Some(prompt) => prompt,
            None => fs::read_to_string(folder.join("prompt.md")).unwrap_or_default(),
        };
        // What starts it: an integration's trigger, `integration/trigger`.
        let trigger = match text(&automation, "trigger") {
            None => Value::Null,
            Some(named_as) => match named_as.split_once('/') {
                Some((integration, trigger)) if named(integration) && named(trigger) => {
                    if !requires.iter().any(|known| known == integration) {
                        requires.push(integration.to_owned());
                    }
                    json!({"integration":integration,"id":trigger})
                }
                _ => {
                    return Err(format!(
                        "{file}: a trigger is named integration/trigger, not {named_as}"
                    ));
                }
            },
        };
        found.push(json!({"id":key,
            // What an automation of it is called to begin with, and a line about it.
            "name":text(&automation, "name").or_else(|| text(plugin, "name")).unwrap_or_else(|| key.clone()),
            "description":text(&automation, "description").or_else(|| text(plugin, "description")),
            "category":text(&automation, "category"),
            "trigger":trigger,
            "prompt":prompt.trim(),
            // What a later event of the same thread is told, in the
            // conversation the first one started (`followUp`, a file of
            // its folder or the words; `followup.md` if there is one).
            "followUp":follow_up(&folder, &automation),
            "reply":text(&automation, "reply"),
            "modeId":text(&automation, "modeId"),
            "concurrency":automation["concurrency"].as_u64().filter(|count| *count > 0),
            "orchestration": match automation.get("orchestration") {
                Some(value) if !value.is_null() => {
                    crate::schedule::validate_orchestration_policy(value)
                        .map_err(|error| format!("{file}: {error}"))?
                }
                _ => Value::Null,
            },
            "params":params(&automation["params"], &file)?}));
    }
    Ok(found)
}

/// What an automation tells its conversation of a later event of the
/// same thread: `followUp` (a file of its folder, or the words), else
/// `followup.md` there; `None` without either.
fn follow_up(folder: &Path, automation: &Value) -> Option<String> {
    let said = match text(automation, "followUp") {
        Some(name) if !name.contains('\n') && folder.join(&name).is_file() => {
            fs::read_to_string(folder.join(&name)).ok()?
        }
        Some(words) => words,
        None => fs::read_to_string(folder.join("followup.md")).ok()?,
    };
    Some(said.trim().to_owned()).filter(|said| !said.is_empty())
}

/// The MCP servers a plugin brings, by name: `.mcp.json` of its folder,
/// as Claude Code and Codex read it (under `mcpServers`, or the file
/// itself a server a name).
fn servers(dir: &Path) -> Vec<String> {
    let Some(said) = fs::read(dir.join(".mcp.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    else {
        return Vec::new();
    };
    let listed = if said["mcpServers"].is_object() {
        &said["mcpServers"]
    } else {
        &said
    };
    listed
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, server)| server.is_object())
        .map(|(name, _)| name.clone())
        .collect()
}

/// The skills a plugin brings: each a folder of its `skills` with a
/// `SKILL.md` in it, as Claude Code keeps them (what it is called and
/// when to use it are at the head of that file). They need no word in
/// the manifest: being there is enough.
fn skills(dir: &Path) -> Vec<Value> {
    let mut found: Vec<Value> = fs::read_dir(dir.join("skills"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let key = entry
                .file_name()
                .to_str()
                .filter(|key| named(key))?
                .to_owned();
            let file = entry.path().join("SKILL.md");
            let words = fs::read_to_string(&file).ok()?;
            // Its head: the lines between the first two `---`.
            let head = words.strip_prefix("---")?.split_once("\n---")?.0;
            let said = |name: &str| {
                head.lines().find_map(|line| {
                    let value = line.strip_prefix(name)?.strip_prefix(':')?.trim();
                    let value = value.trim_matches(|quote| quote == '"' || quote == '\'');
                    (!value.is_empty()).then(|| value.to_owned())
                })
            };
            Some(
                json!({"id":key,"name":said("name").unwrap_or_else(|| key.clone()),
                "description":said("description"),"file":file.display().to_string()}),
            )
        })
        .collect();
    found.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    found
}

/// `from` and all in it, copied to `to`.
fn copy(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// What a plugin brings an agent (its skills, its MCP servers) as a
/// plugin of Claude Code's own, for the agent of an automation made from
/// it (`claude --plugin-dir`). One that is Claude Code's plugin already
/// (a `.claude-plugin/plugin.json` of its own) is handed over as it is.
/// For any other, a folder in what the plugin keeps, with the manifest
/// Claude Code asks for, the skills as they are now and its `.mcp.json`,
/// copied each time (the plugin's own folder is its author's, and what
/// was updated is what the next agent has); `${CLAUDE_PLUGIN_ROOT}` in
/// that file is the plugin's own folder, where what it names is. None
/// when it brings neither.
pub fn claude_plugin(home: &Path, plugin: &Value) -> Option<PathBuf> {
    let brings = |what: &str| plugin[what].as_array().is_some_and(|all| !all.is_empty());
    if !brings("skills") && !brings("mcp") {
        return None;
    }
    let id = plugin["id"].as_str()?;
    let dir = Path::new(plugin["dir"].as_str()?);
    if dir.join(".claude-plugin/plugin.json").is_file() {
        return Some(dir.to_owned());
    }
    let made = data(home, id).join("claude-plugin");
    secluded(&made.join(".claude-plugin")).ok()?;
    let manifest =
        json!({"name":id,"description":plugin["description"],"version":plugin["version"]});
    fs::write(
        made.join(".claude-plugin/plugin.json"),
        serde_json::to_vec_pretty(&manifest).ok()?,
    )
    .ok()?;
    clear(&made.join("skills")).ok()?;
    if brings("skills") {
        copy(&dir.join("skills"), &made.join("skills")).ok()?;
    }
    clear(&made.join(".mcp.json")).ok()?;
    if brings("mcp") {
        let servers = fs::read_to_string(dir.join(".mcp.json")).ok()?;
        fs::write(
            made.join(".mcp.json"),
            servers.replace("${CLAUDE_PLUGIN_ROOT}", &dir.display().to_string()),
        )
        .ok()?;
    }
    Some(made)
}

/// A choice of a parameter: its value, and the words shown for it. In
/// a manifest or from a command, a text is both; an object says each.
fn choice(option: &Value) -> Option<Value> {
    let value = match option {
        Value::String(value) => value.trim(),
        other => other["value"].as_str()?.trim(),
    };
    (!value.is_empty() && !value.contains(',')).then(|| {
        json!({"value":value,"label":option["label"].as_str().unwrap_or(value),"hint":option["hint"].as_str()})
    })
}

/// Where the ones that come with Aries are, if any do: the folder
/// `ARIES_BUNDLED_PLUGINS` names, else `plugins` beside this program
/// itself (as the app's bundle has it).
fn bundled() -> Option<PathBuf> {
    std::env::var_os("ARIES_BUNDLED_PLUGINS")
        .map(PathBuf::from)
        .or_else(|| {
            let program = fs::canonicalize(std::env::current_exe().ok()?).ok()?;
            Some(program.parent()?.join("plugins"))
        })
        .filter(|folder| folder.is_dir())
}

/// Which are turned off, which of those that come with Aries are put
/// away, and which of its optional ones were brought in:
/// `{"off":[ids],"away":[ids],"brought":[ids]}`.
pub(crate) fn kept(home: &Path) -> Value {
    fs::read(home.join("plugins.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_else(|| json!({}))
}

pub(crate) fn among(kept: &Value, list: &str, id: &str) -> bool {
    kept[list]
        .as_array()
        .is_some_and(|ids| ids.iter().any(|known| known == id))
}

/// Puts `id` on `list` or takes it off, and keeps that.
pub(crate) fn mark(home: &Path, list: &str, id: &str, on: bool) -> Result<(), String> {
    let mut all = kept(home);
    let mut ids: Vec<Value> = all[list].as_array().cloned().unwrap_or_default();
    ids.retain(|known| known != id);
    if on {
        ids.push(json!(id));
    }
    all[list] = json!(ids);
    crate::state::write(
        home,
        "plugins.json",
        &serde_json::to_vec(&all).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())
}

/// Whether one that comes with Aries is put away: it was removed, or it
/// is optional and nobody brought it in.
fn hidden(kept: &Value, optional: bool, id: &str) -> bool {
    among(kept, "away", id) || (optional && !among(kept, "brought", id))
}

/// One that comes with Aries, there again (or, optional, for the first time).
fn bring(home: &Path, id: &str) -> Result<(), String> {
    mark(home, "away", id, false)?;
    mark(home, "brought", id, true)
}

/// Those that come with Aries and are put away: to bring back.
fn away(home: &Path) -> Vec<Value> {
    let kept = kept(home);
    let installed = list(home);
    bundled()
        .and_then(|folder| fs::read_dir(folder).ok())
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_owned();
            if installed.iter().any(|package| package["id"] == name.as_str()) {
                return None;
            }
            let package = read(&entry.path(), &name).ok()?;
            if !hidden(&kept, package["optional"] == true, &name) {
                return None;
            }
            Some(json!({"id":name,"kind":package["kind"],"name":package["name"],"description":package["description"]}))
        })
        .collect()
}

/// Reads a single top-level installed or bundled plugin/integration directory,
/// returning `None` if it is not a directory or is a hidden bundled package.
fn load_top_level(kept: &Value, path: PathBuf, name: &str, builtin: bool) -> Option<Value> {
    if !path.is_dir() {
        return None;
    }
    let linked =
        !builtin && fs::symlink_metadata(&path).is_ok_and(|kind| kind.file_type().is_symlink());
    let dir = fs::canonicalize(&path).unwrap_or(path);
    let read_result = read(&dir, name);
    // One that comes with Aries and is put away is not there.
    if builtin
        && hidden(
            kept,
            read_result
                .as_ref()
                .is_ok_and(|package| package["optional"] == true),
            name,
        )
    {
        return None;
    }
    // One that cannot be read still says which it is, by its manifest.
    let mut package = read_result.unwrap_or_else(|error| {
        json!({"id":name,"name":name,"error":error,"dir":dir.display().to_string(),
            "kind":if dir.join(INTEGRATION).is_file() { "integration" } else { "plugin" }})
    });
    // It is found by its folder, whatever its manifest says now.
    package["id"] = json!(name);
    package["enabled"] = json!(!among(kept, "off", name));
    // Where it came from: with Aries, a folder of this computer
    // (linked), a git address (a clone, which can be updated), or
    // a file someone handed on.
    package["source"] = json!(if builtin {
        "builtin"
    } else if linked {
        "folder"
    } else if dir.join(".git").exists() {
        "git"
    } else {
        "file"
    });
    Some(package)
}

/// The integrations and plugins there are, by name. One whose manifest
/// cannot be read is listed with why, to be removed or mended.
pub fn list(home: &Path) -> Vec<Value> {
    let kept = kept(home);
    // Those installed, then those that come with Aries: one installed
    // under an id takes the place of the one that comes with it.
    let mut packages: Vec<Value> = Vec::new();
    let mut seen_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    for (folder, builtin) in [(Some(root(home)), false), (bundled(), true)] {
        for entry in folder
            .and_then(|folder| fs::read_dir(folder).ok())
            .into_iter()
            .flatten()
            .flatten()
        {
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !named(&name) || seen_ids.contains(&name) {
                continue;
            }
            let Some(package) = load_top_level(&kept, entry.path(), &name, builtin) else {
                continue;
            };
            seen_ids.insert(name);
            packages.push(package);
        }
    }
    // The integrations a plugin brings: there while it is, on while it
    // is on. One of the same id there on its own stands in its place.
    let mut brought: Vec<Value> = Vec::new();
    for plugin in packages
        .iter()
        .filter(|package| package["kind"] == "plugin")
    {
        let folder = Path::new(plugin["dir"].as_str().unwrap_or_default()).join("integrations");
        for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let dir = entry.path();
            if !named(&name) || !dir.join(INTEGRATION).is_file() || seen_ids.contains(&name) {
                continue;
            }
            let mut integration = read(&dir, &name).unwrap_or_else(
                |error| json!({"id":name,"name":name,"kind":"integration","error":error,"dir":dir.display().to_string()}),
            );
            integration["id"] = json!(name);
            integration["enabled"] =
                json!(plugin["enabled"] == true && !among(&kept, "off", &name));
            integration["source"] = json!("plugin");
            integration["from"] = plugin["id"].clone();
            seen_ids.insert(name);
            brought.push(integration);
        }
    }
    packages.extend(brought);
    packages.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    packages
}

/// The one of `list` (triggers, automations) with the id `wanted`.
pub fn among_named<'a>(list: &'a Value, wanted: &str) -> Option<&'a Value> {
    list.as_array()
        .into_iter()
        .flatten()
        .find(|entry| entry["id"] == wanted)
}

pub fn find(home: &Path, id: &str) -> Option<Value> {
    if !named(id) {
        return None;
    }
    let kept = kept(home);
    // 1. Installed package directly at `<home>/plugins/<id>`.
    if let Some(package) = load_top_level(&kept, root(home).join(id), id, false) {
        return Some(package);
    }
    // 2. Bundled package directly at `<bundled>/<id>` (when not hidden).
    let bundled_root = bundled();
    if let Some(ref folder) = bundled_root
        && let Some(package) = load_top_level(&kept, folder.join(id), id, true)
    {
        return Some(package);
    }
    // 3. Integration bundled inside a visible top-level plugin (`<plugin>/integrations/<id>`):
    //    stat the exact candidate path before reading any manifest so unrelated plugins
    //    are never parsed.
    let mut seen_parents: std::collections::HashSet<String> = std::collections::HashSet::new();
    for (folder, builtin) in [(Some(root(home)), false), (bundled_root, true)] {
        for entry in folder
            .and_then(|folder| fs::read_dir(folder).ok())
            .into_iter()
            .flatten()
            .flatten()
        {
            let Some(parent_name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !named(&parent_name) || seen_parents.contains(&parent_name) {
                continue;
            }
            let parent_path = entry.path();
            if !parent_path.is_dir() {
                continue;
            }
            if !builtin {
                seen_parents.insert(parent_name.clone());
            }
            let parent_dir = fs::canonicalize(&parent_path).unwrap_or(parent_path);
            if parent_dir.join(INTEGRATION).is_file() {
                continue;
            }
            let integration_dir = parent_dir.join("integrations").join(id);
            if !integration_dir.join(INTEGRATION).is_file() {
                continue;
            }
            if builtin {
                let optional = read(&parent_dir, &parent_name)
                    .is_ok_and(|package| package["optional"] == true);
                if hidden(&kept, optional, &parent_name) {
                    continue;
                }
                seen_parents.insert(parent_name.clone());
            }
            let parent_enabled = !among(&kept, "off", &parent_name);
            let mut integration = read(&integration_dir, id).unwrap_or_else(|error| {
                json!({"id":id,"name":id,"kind":"integration","error":error,"dir":integration_dir.display().to_string()})
            });
            integration["id"] = json!(id);
            integration["enabled"] = json!(parent_enabled && !among(&kept, "off", id));
            integration["source"] = json!("plugin");
            integration["from"] = json!(parent_name);
            return Some(integration);
        }
    }
    None
}

/// The values set on this computer for its own parameters.
pub(crate) fn own(home: &Path, id: &str) -> serde_json::Map<String, Value> {
    fs::read(data(home, id).join("params.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|values| values.as_object().cloned())
        .unwrap_or_default()
}

/// What was set on this computer for `from` under names that are
/// `to`'s own now, and `from`'s no longer, set for `to` where it has
/// nothing: settings follow an automation to the plugin it comes from.
pub fn inherit(home: &Path, from: &Value, to: &Value) {
    let asks = |package: &Value, name: &str| {
        package["params"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|param| param["name"] == name)
    };
    let (Some(old), Some(new)) = (from["id"].as_str(), to["id"].as_str()) else {
        return;
    };
    let mut values = own(home, new);
    let mut moved = false;
    for (name, value) in own(home, old) {
        if asks(to, &name) && !asks(from, &name) && !values.contains_key(&name) {
            values.insert(name, value);
            moved = true;
        }
    }
    if moved
        && secluded(&data(home, new)).is_ok()
        && let Ok(bytes) = serde_json::to_vec(&values)
    {
        let _ = crate::state::write(&data(home, new), "params.json", &bytes);
    }
}

/// What any script the service runs for an automation is told of the
/// service itself: where it is, and `aries` on its `PATH`, by which
/// it calls an integration or a plugin (`aries use`).
pub fn reach(home: &Path) -> Vec<(String, String)> {
    vec![
        ("ARIES_SERVICE_HOME".to_owned(), home.display().to_string()),
        (
            "PATH".to_owned(),
            format!(
                "{}:{}",
                home.join("bin").display(),
                std::env::var("PATH").unwrap_or_default()
            ),
        ),
    ]
}

/// What an integration's or a plugin's scripts are told besides what
/// they are asked: where it is, where it keeps what is its own, and
/// each of its own parameters, the value set here over the manifest's.
pub fn environment(home: &Path, plugin: &Value) -> Vec<(String, String)> {
    let id = plugin["id"].as_str().unwrap_or_default();
    let set = own(home, id);
    let mut env = reach(home);
    env.extend([
        (
            "ARIES_PLUGIN_DIR".to_owned(),
            plugin["dir"].as_str().unwrap_or_default().to_owned(),
        ),
        (
            "ARIES_PLUGIN_DATA".to_owned(),
            data(home, id).display().to_string(),
        ),
    ]);
    for param in plugin["params"].as_array().into_iter().flatten() {
        let name = param["name"].as_str().unwrap_or_default();
        let value = set
            .get(name)
            .and_then(Value::as_str)
            .or(param["value"].as_str())
            .unwrap_or_default();
        env.push((
            format!("ARIES_PARAM_{}", name.to_ascii_uppercase()),
            value.to_owned(),
        ));
    }
    env
}

/// A parameter as a client asks for it: its command is the service's
/// to run, not a client's to read.
fn asked(param: &mut Value) {
    param["dynamic"] = json!(param["optionsFrom"].is_string());
    let checkable = param["check"].is_string();
    let installable = param["install"].is_string();
    let removable = param["remove"].is_string();
    if let Some(fields) = param.as_object_mut() {
        fields.remove("optionsFrom");
        fields.remove("check");
        fields.remove("install");
        fields.remove("remove");
        fields.remove("prompt");
        fields.remove("var");
        if checkable {
            fields.insert("checkable".to_owned(), json!(true));
        }
        if installable {
            fields.insert("installable".to_owned(), json!(true));
        }
        if removable {
            fields.insert("removable".to_owned(), json!(true));
        }
        if fields.get("guide").is_some_and(Value::is_null) {
            fields.remove("guide");
        }
    }
}

/// `plugin` as a client is shown it: a secret parameter is said to be
/// set or not, and never what it is.
fn shown(home: &Path, mut plugin: Value) -> Value {
    let set = own(home, plugin["id"].as_str().unwrap_or_default());
    // Its picture, whole: a client may be on another device, and has no
    // way to this folder.
    let icon = plugin["logo"].as_str().and_then(|file| {
        use base64::Engine;
        let kind = match Path::new(file).extension()?.to_str()? {
            "png" => "png",
            "webp" => "webp",
            "gif" => "gif",
            _ => "jpeg",
        };
        let bytes = fs::read(file).ok()?;
        Some(format!(
            "data:image/{kind};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ))
    });
    plugin["icon"] = json!(icon);
    if let Some(fields) = plugin.as_object_mut() {
        fields.remove("logo");
    }
    for param in plugin["params"].as_array_mut().into_iter().flatten() {
        let name = param["name"].as_str().unwrap_or_default().to_owned();
        let changed = set.contains_key(&name);
        if let Some(value) = set.get(&name) {
            param["value"] = value.clone();
        }
        param["changed"] = json!(changed);
        asked(param);
        // One that may be left empty is never missing.
        param["filled"] = json!(
            param["optional"] == true
                || param["value"]
                    .as_str()
                    .is_some_and(|value| !value.is_empty())
        );
        if param["secret"] == true {
            param["value"] = Value::Null;
        }
    }
    // A trigger's probe is the service's to run, as a choice's command
    // is; so is how either answers. What each automation says for
    // itself is asked for with the automation.
    for list in ["triggers", "automations"] {
        for entry in plugin[list].as_array_mut().into_iter().flatten() {
            entry["replies"] = json!(entry["reply"].is_string());
            if let Some(fields) = entry.as_object_mut() {
                fields.remove("probe");
                fields.remove("reply");
            }
            for param in entry["params"].as_array_mut().into_iter().flatten() {
                asked(param);
            }
        }
    }
    // Strip internal todo check/action command strings before sending to clients.
    for map_key in ["todoChecks", "todoActions"] {
        if let Some(entries) = plugin[map_key].as_object_mut() {
            for entry in entries.values_mut() {
                if let Some(obj) = entry.as_object_mut() {
                    obj.remove("command");
                    obj.remove("previewCommand");
                }
            }
        }
    }
    plugin
}

pub(crate) async fn git(args: &[&str], cwd: &Path) -> Result<(), String> {
    let output = tokio::time::timeout(
        Duration::from_secs(120),
        tokio::process::Command::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "git took longer than two minutes".to_owned())?
    .map_err(|error| format!("git: {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    let said = String::from_utf8_lossy(&output.stderr);
    Err(said
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("git failed")
        .trim()
        .to_owned())
}

/// Ends every process in the group (on Windows, the tree) the command
/// started as `pgid`.
fn kill_process_group(pgid: u32) {
    crate::platform::kill_tree(pgid);
}

enum RunGroupError {
    Timeout(String),
    Io(String),
}

impl RunGroupError {
    fn into_message(self) -> String {
        match self {
            Self::Timeout(msg) | Self::Io(msg) => msg,
        }
    }
}

/// Maximum stdout/stderr bytes retained per plugin command; remaining bytes
/// are drained to EOF so noisy children cannot allocate unbounded RAM or block.
const MAX_PLUGIN_OUTPUT_BYTES: usize = 4 * 1024 * 1024;

async fn read_capped<R: tokio::io::AsyncRead + Unpin>(mut pipe: R, limit: usize) -> Vec<u8> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match tokio::io::AsyncReadExt::read(&mut pipe, &mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if buf.len() < limit {
                    let keep = (limit - buf.len()).min(n);
                    buf.extend_from_slice(&chunk[..keep]);
                }
            }
        }
    }
    buf
}

/// Runs a prepared `Command` in its own process group with optional stdin
/// bytes and capped stdout/stderr capture so timeouts and cancellation
/// terminate any child or grandchild processes cleanly.
async fn run_cmd_in_group_outcome(
    mut cmd: tokio::process::Command,
    dir: &str,
    envs: Vec<(String, String)>,
    stdin_bytes: Option<&[u8]>,
    timeout: Duration,
    timeout_msg: &str,
) -> Result<std::process::Output, RunGroupError> {
    cmd.current_dir(dir)
        .envs(envs)
        .stdin(if stdin_bytes.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd
        .spawn()
        .map_err(|error| RunGroupError::Io(error.to_string()))?;
    let pgid = child.id();

    struct GroupGuard(Option<u32>);
    impl Drop for GroupGuard {
        fn drop(&mut self) {
            if let Some(pgid) = self.0.take() {
                kill_process_group(pgid);
            }
        }
    }
    let mut guard = GroupGuard(pgid);

    let mut stdin_pipe = child.stdin.take();
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let write_in = async {
        if let (Some(mut pipe), Some(bytes)) = (stdin_pipe.take(), stdin_bytes) {
            let _ = tokio::io::AsyncWriteExt::write_all(&mut pipe, bytes).await;
            let _ = tokio::io::AsyncWriteExt::shutdown(&mut pipe).await;
        }
    };
    let read_out = async {
        match stdout_pipe.take() {
            Some(pipe) => read_capped(pipe, MAX_PLUGIN_OUTPUT_BYTES).await,
            None => Vec::new(),
        }
    };
    let read_err = async {
        match stderr_pipe.take() {
            Some(pipe) => read_capped(pipe, MAX_PLUGIN_OUTPUT_BYTES).await,
            None => Vec::new(),
        }
    };
    let run = async {
        let ((), status, stdout, stderr) = tokio::join!(write_in, child.wait(), read_out, read_err);
        status.map(|status| std::process::Output {
            status,
            stdout,
            stderr,
        })
    };

    match tokio::time::timeout(timeout, run).await {
        Ok(result) => {
            guard.0 = None;
            result.map_err(|error| RunGroupError::Io(error.to_string()))
        }
        Err(_) => {
            if let Some(pgid) = guard.0.take() {
                kill_process_group(pgid);
            }
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(RunGroupError::Timeout(timeout_msg.to_owned()))
        }
    }
}

/// Runs a plugin shell command in its own process group with optional stdin
/// bytes so timeouts and cancellation terminate any child or grandchild
/// processes cleanly, distinguishing timeouts from spawn/wait I/O errors.
async fn run_in_group_outcome(
    command: &str,
    dir: &str,
    envs: Vec<(String, String)>,
    stdin_bytes: Option<&[u8]>,
    timeout: Duration,
    timeout_msg: &str,
) -> Result<std::process::Output, RunGroupError> {
    run_cmd_in_group_outcome(
        crate::platform::sh(command),
        dir,
        envs,
        stdin_bytes,
        timeout,
        timeout_msg,
    )
    .await
}

/// Runs a plugin shell command in its own process group with optional stdin
/// bytes so timeouts and cancellation terminate any child or grandchild
/// processes cleanly.
async fn run_in_group_with_stdin(
    command: &str,
    dir: &str,
    envs: Vec<(String, String)>,
    stdin_bytes: Option<&[u8]>,
    timeout: Duration,
    timeout_msg: &str,
) -> Result<std::process::Output, String> {
    run_in_group_outcome(command, dir, envs, stdin_bytes, timeout, timeout_msg)
        .await
        .map_err(RunGroupError::into_message)
}

/// Runs a plugin shell command in its own process group so timeouts and
/// cancellation terminate any child or grandchild processes (e.g. Python/npm)
/// instead of leaving background mutations running on the host.
async fn run_in_group(
    command: &str,
    dir: &str,
    envs: Vec<(String, String)>,
    timeout: Duration,
    timeout_msg: &str,
) -> Result<std::process::Output, String> {
    run_in_group_with_stdin(command, dir, envs, None, timeout, timeout_msg).await
}

fn todo_checks(raw: &Value, file: &str) -> Result<serde_json::Map<String, Value>, String> {
    let mut out = serde_json::Map::new();
    let Some(map) = raw.as_object() else {
        return Ok(out);
    };
    for (key, entry) in map {
        if !named(key) {
            return Err(format!(
                "{file}: todoChecks key '{key}' may have letters, digits, - _ and . only"
            ));
        }
        let command = text(entry, "command")
            .ok_or_else(|| format!("{file}: todoChecks.{key} needs a command"))?;
        let label = text(entry, "label").unwrap_or_else(|| key.clone());
        out.insert(
            key.clone(),
            json!({
                "id": key,
                "label": label,
                "command": command,
            }),
        );
    }
    Ok(out)
}

fn todo_actions(raw: &Value, file: &str) -> Result<serde_json::Map<String, Value>, String> {
    let mut out = serde_json::Map::new();
    let Some(map) = raw.as_object() else {
        return Ok(out);
    };
    for (key, entry) in map {
        if !named(key) {
            return Err(format!(
                "{file}: todoActions key '{key}' may have letters, digits, - _ and . only"
            ));
        }
        let command = text(entry, "command")
            .ok_or_else(|| format!("{file}: todoActions.{key} needs a command"))?;
        let preview_command = text(entry, "previewCommand");
        let label = text(entry, "label").unwrap_or_else(|| key.clone());
        let kind = text(entry, "kind").unwrap_or_else(|| "external_message".to_owned());
        // External-side-effect actions always default to requiring user confirmation.
        let requires_confirm = entry["requiresConfirm"].as_bool().unwrap_or(true);
        let mut action = json!({
            "id": key,
            "label": label,
            "kind": kind,
            "requiresConfirm": requires_confirm,
            "command": command,
            "hasPreview": preview_command.is_some(),
        });
        if let Some(preview_cmd) = preview_command {
            action["previewCommand"] = json!(preview_cmd);
        }
        out.insert(key.clone(), action);
    }
    Ok(out)
}

fn parse_last_json_object(stdout: &str) -> Option<Value> {
    serde_json::from_str::<Value>(stdout.trim())
        .ok()
        .filter(Value::is_object)
        .or_else(|| {
            stdout
                .lines()
                .rev()
                .find(|line| !line.trim().is_empty())
                .and_then(|line| serde_json::from_str::<Value>(line.trim()).ok())
                .filter(Value::is_object)
        })
}

/// Runs a plugin's whitelisted read-only `todoChecks[check_id]` script, passing
/// `payload` as stdin JSON and returning its JSON object response.
pub(crate) async fn run_todo_check(
    home: &Path,
    plugin_id: &str,
    check_id: &str,
    payload: &Value,
) -> Result<Value, String> {
    let plugin = find(home, plugin_id)
        .filter(|p| p["error"].is_null())
        .ok_or_else(|| format!("Plugin {plugin_id} is not installed"))?;
    if plugin["enabled"] == false {
        return Err(format!(
            "{} is turned off",
            plugin["name"].as_str().unwrap_or(plugin_id)
        ));
    }
    let command = plugin["todoChecks"]
        .get(check_id)
        .and_then(|entry| entry["command"].as_str())
        .ok_or_else(|| format!("Plugin {plugin_id} has no todoCheck '{check_id}'"))?;
    let dir = plugin["dir"].as_str().unwrap_or_default();
    let input = serde_json::to_vec(payload).map_err(|e| e.to_string())?;
    let output = run_in_group_with_stdin(
        command,
        dir,
        environment(home, &plugin),
        Some(&input),
        Duration::from_secs(30),
        "Todo check took longer than 30s",
    )
    .await?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if let Some(obj) = parse_last_json_object(&stdout) {
        return Ok(obj);
    }
    if output.status.success() {
        Ok(json!({ "outcome": "unknown", "message": stdout.trim() }))
    } else {
        let msg = stderr
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .or_else(|| stdout.lines().rev().find(|l| !l.trim().is_empty()))
            .unwrap_or("Check failed");
        Err(msg.trim().to_owned())
    }
}

/// Distinguishes confirmed pre-delivery refusal from ambiguous delivery failure
/// (timeout, signal kill, or `{ "uncertain": true }`) so callers never auto-retry
/// an external send that may have already been accepted by the remote service.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum TodoActionError {
    Definite(String),
    Uncertain(String),
}

/// Runs a plugin's explicitly declared read-only `todoActions[action_id].previewCommand`.
/// Never falls back to executing `command` during confirmation preparation.
pub(crate) async fn run_todo_action_preview(
    home: &Path,
    plugin_id: &str,
    action_id: &str,
    payload: &Value,
) -> Result<Value, String> {
    let plugin = find(home, plugin_id)
        .filter(|p| p["error"].is_null())
        .ok_or_else(|| format!("Plugin {plugin_id} is not installed"))?;
    if plugin["enabled"] == false {
        return Err(format!(
            "{} is turned off",
            plugin["name"].as_str().unwrap_or(plugin_id)
        ));
    }
    let entry = plugin["todoActions"]
        .get(action_id)
        .ok_or_else(|| format!("Plugin {plugin_id} has no todoAction '{action_id}'"))?;
    let preview_command = entry["previewCommand"].as_str().ok_or_else(|| {
        format!(
            "Plugin {plugin_id} todoAction '{action_id}' does not declare a read-only previewCommand"
        )
    })?;
    let dir = plugin["dir"].as_str().unwrap_or_default();
    let input = serde_json::to_vec(payload).map_err(|e| e.to_string())?;
    let output = run_in_group_with_stdin(
        preview_command,
        dir,
        environment(home, &plugin),
        Some(&input),
        Duration::from_secs(30),
        "Todo action preview took longer than 30s",
    )
    .await?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if let Some(obj) = parse_last_json_object(&stdout) {
        let ok = obj["ok"].as_bool().unwrap_or(output.status.success());
        if ok {
            return Ok(obj);
        }
        let msg = obj["message"]
            .as_str()
            .or_else(|| obj["error"].as_str())
            .unwrap_or("Preview failed");
        return Err(msg.to_owned());
    }
    let msg = stderr
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .or_else(|| stdout.lines().rev().find(|l| !l.trim().is_empty()))
        .unwrap_or("Preview failed");
    Err(msg.trim().to_owned())
}

/// Runs a plugin's whitelisted `todoActions[action_id]` script. Only callable
/// after explicit user confirmation via `todo/action/run`.
pub(crate) async fn run_todo_action(
    home: &Path,
    plugin_id: &str,
    action_id: &str,
    payload: &Value,
) -> Result<Value, TodoActionError> {
    let plugin = find(home, plugin_id)
        .filter(|p| p["error"].is_null())
        .ok_or_else(|| TodoActionError::Definite(format!("Plugin {plugin_id} is not installed")))?;
    if plugin["enabled"] == false {
        return Err(TodoActionError::Definite(format!(
            "{} is turned off",
            plugin["name"].as_str().unwrap_or(plugin_id)
        )));
    }
    let command = plugin["todoActions"]
        .get(action_id)
        .and_then(|entry| entry["command"].as_str())
        .ok_or_else(|| {
            TodoActionError::Definite(format!(
                "Plugin {plugin_id} has no todoAction '{action_id}'"
            ))
        })?;
    let dir = plugin["dir"].as_str().unwrap_or_default();
    let input =
        serde_json::to_vec(payload).map_err(|e| TodoActionError::Definite(e.to_string()))?;
    let output = match run_in_group_outcome(
        command,
        dir,
        environment(home, &plugin),
        Some(&input),
        Duration::from_secs(75),
        "Todo action took longer than 75s; delivery outcome uncertain",
    )
    .await
    {
        Ok(output) => output,
        Err(RunGroupError::Timeout(msg)) => return Err(TodoActionError::Uncertain(msg)),
        Err(RunGroupError::Io(msg)) => return Err(TodoActionError::Definite(msg)),
    };
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if let Some(obj) = parse_last_json_object(&stdout) {
        let ok = obj["ok"].as_bool().unwrap_or(output.status.success());
        if ok {
            return Ok(obj);
        }
        let msg = obj["message"]
            .as_str()
            .or_else(|| obj["error"].as_str())
            .unwrap_or("Action failed")
            .to_owned();
        if obj["uncertain"].as_bool() == Some(true) {
            return Err(TodoActionError::Uncertain(msg));
        }
        return Err(TodoActionError::Definite(msg));
    }
    if output.status.success() {
        let msg = stdout
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("Sent")
            .trim();
        Ok(json!({ "ok": true, "message": msg }))
    } else if output.status.code().is_none() {
        Err(TodoActionError::Uncertain(
            "Action process terminated unexpectedly; delivery outcome uncertain".to_owned(),
        ))
    } else {
        let msg = stderr
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .or_else(|| stdout.lines().rev().find(|l| !l.trim().is_empty()))
            .unwrap_or("Action failed");
        Err(TodoActionError::Definite(msg.trim().to_owned()))
    }
}

/// Runs a command of an integration's or a plugin's in its folder, with what its scripts
/// are told, and answers what it wrote; why it failed, in its own last
/// words, when it did.
async fn run(
    home: &Path,
    plugin: &Value,
    command: &str,
    patience: Duration,
) -> Result<String, String> {
    let output = tokio::time::timeout(
        patience,
        crate::platform::sh(command)
            .current_dir(plugin["dir"].as_str().unwrap_or_default())
            .envs(environment(home, plugin))
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| format!("Took longer than {}s", patience.as_secs()))?
    .map_err(|error| error.to_string())?;
    let last = |bytes: &[u8]| {
        String::from_utf8_lossy(bytes)
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or_default()
            .trim()
            .to_owned()
    };
    if output.status.success() {
        Ok(last(&output.stdout))
    } else {
        let said = last(&output.stderr);
        Err(if said.is_empty() {
            output.status.to_string()
        } else {
            said
        })
    }
}

/// What those that are there and on read of the agents' plans: the
/// entries each one's `usage` command prints (`{"providers":[…]}` or the
/// list itself), for `provider.usage.list.response`. One that fails or
/// prints something else adds nothing.
pub async fn usage(home: &Path) -> Vec<Value> {
    let mut entries = Vec::new();
    for plugin in list(home) {
        let (true, Some(command)) = (plugin["enabled"] == true, plugin["usage"].as_str()) else {
            continue;
        };
        let Ok(said) = run(home, &plugin, command, Duration::from_secs(40)).await else {
            continue;
        };
        let Ok(mut read) = serde_json::from_str::<Value>(&said) else {
            continue;
        };
        if read.is_object() {
            read = read["providers"].take();
        }
        entries.extend(
            read.as_array()
                .into_iter()
                .flatten()
                .filter(|entry| entry["providerId"].is_string() && entry["windows"].is_array())
                .cloned(),
        );
    }
    entries
}

/// What is at `path`, gone: a link taken away, a folder with all in it.
pub(crate) fn clear(path: &Path) -> Result<(), String> {
    let Ok(kind) = fs::symlink_metadata(path) else {
        return Ok(());
    };
    if kind.file_type().is_symlink() {
        crate::platform::remove_link(path)
    } else if kind.is_file() {
        fs::remove_file(path)
    } else {
        fs::remove_dir_all(path)
    }
    .map_err(|error| error.to_string())
}

pub(crate) fn secluded(path: &Path) -> Result<(), String> {
    let mut directory = fs::DirBuilder::new();
    directory.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory.create(path).map_err(|error| error.to_string())
}

/// Installs the integration or plugin at `source`: a folder of this computer, linked;
/// anything else is a git address, cloned. One already installed under
/// its id is replaced; what it kept stays.
pub async fn add(home: &Path, source: &str) -> Result<Value, String> {
    let source = source.trim();
    if source.is_empty() || source.starts_with('-') {
        return Err("Give a git address, or a folder of this computer".into());
    }
    let plugins = root(home);
    secluded(&plugins)?;
    let local = match source.strip_prefix("~/") {
        Some(rest) => std::env::var_os("HOME").map(|user| PathBuf::from(user).join(rest)),
        None => Some(PathBuf::from(source)),
    }
    .filter(|path| path.is_absolute() && path.is_dir());
    let id = if let Some(folder) = local {
        let folder = fs::canonicalize(folder).map_err(|error| error.to_string())?;
        let name = folder
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        let plugin = read(&folder, name)?;
        let id = plugin["id"].as_str().unwrap_or_default().to_owned();
        let target = plugins.join(&id);
        clear(&target)?;
        crate::platform::link_dir(&folder, &target).map_err(|error| error.to_string())?;
        id
    } else {
        let incoming = plugins.join(format!(".incoming-{}", crate::state::id()));
        // Without an id of its own it has its repository's name.
        let name = source
            .trim_end_matches('/')
            .trim_end_matches(".git")
            .rsplit(['/', ':'])
            .next()
            .unwrap_or_default();
        let cloned = git(
            &[
                "clone",
                "--depth",
                "1",
                "--",
                source,
                incoming.to_str().ok_or("Invalid service home")?,
            ],
            &plugins,
        )
        .await
        .and_then(|()| read(&incoming, name));
        let id = match cloned {
            Ok(plugin) => plugin["id"].as_str().unwrap_or_default().to_owned(),
            Err(error) => {
                let _ = clear(&incoming);
                return Err(error);
            }
        };
        let target = plugins.join(&id);
        clear(&target)?;
        fs::rename(&incoming, &target).map_err(|error| error.to_string())?;
        id
    };
    secluded(&data(home, &id))?;
    find(home, &id).ok_or_else(|| "It was not installed".into())
}

/// What a client asks of integrations and plugins, each named by its
/// id (`pluginId`) whichever it is: `plugin/list`, `plugin/add` (a
/// `source`), `plugin/update`, `plugin/remove` and the rest.
pub async fn handle(shared: &Shared, request: &Value) -> Result<Value, String> {
    let kind = request["type"].as_str().unwrap_or_default();
    let home = shared.borrow().home.clone();
    let id = request["pluginId"].as_str().unwrap_or_default();
    // What it offers, used: its own command with what was asked, run
    // as the plugin it is. Its answer is all there is to say back.
    if kind == "plugin/use" {
        let plugin = find(&home, id)
            .filter(|plugin| plugin["error"].is_null())
            .ok_or_else(|| format!("The plugin {id} is not installed"))?;
        if plugin["enabled"] == false {
            return Err(format!(
                "{} is turned off",
                plugin["name"].as_str().unwrap_or(id)
            ));
        }
        let offered = plugin["use"]
            .as_str()
            .ok_or_else(|| format!("The plugin {id} offers nothing to use"))?;
        let args: Vec<&str> = request["args"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let mut cmd = crate::platform::sh(&format!("{offered} \"$@\""));
        cmd.arg("aries-plugin").args(args);
        let output = run_cmd_in_group_outcome(
            cmd,
            plugin["dir"].as_str().unwrap_or_default(),
            environment(&home, &plugin),
            None,
            Duration::from_secs(60),
            "Took longer than 60s",
        )
        .await
        .map_err(RunGroupError::into_message)?;
        return Ok(envelope(
            "plugin/use/response",
            json!({"requestId":request["requestId"],"code":output.status.code().unwrap_or(1),
                "output":String::from_utf8_lossy(&output.stdout),"errors":String::from_utf8_lossy(&output.stderr)}),
        ));
    }
    // Live readiness/installation check or explicit install/remove action for a parameter.
    if kind == "plugin/param-check" || kind == "plugin/param-action" {
        let plugin = find(&home, id)
            .filter(|plugin| plugin["error"].is_null())
            .ok_or("Unknown plugin")?;
        if plugin["enabled"] == false {
            return Err(format!(
                "{} is turned off",
                plugin["name"].as_str().unwrap_or(id)
            ));
        }
        let name = request["name"].as_str().unwrap_or_default();
        let asked_of = match (request["trigger"].as_str(), request["automation"].as_str()) {
            (Some(trigger), _) => {
                among_named(&plugin["triggers"], trigger).map(|found| &found["params"])
            }
            (_, Some(automation)) => {
                among_named(&plugin["automations"], automation).map(|found| &found["params"])
            }
            _ => Some(&plugin["params"]),
        };
        let param = asked_of
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .find(|param| param["name"] == name)
            .ok_or("Unknown parameter")?;
        let (field, timeout, timeout_msg) = if kind == "plugin/param-check" {
            (
                "check",
                Duration::from_secs(10),
                "Check took longer than 10s",
            )
        } else {
            match request["action"].as_str() {
                Some("install") => (
                    "install",
                    Duration::from_secs(180),
                    "Install took longer than 180s",
                ),
                Some("remove") => (
                    "remove",
                    Duration::from_secs(120),
                    "Remove took longer than 120s",
                ),
                _ => return Err("Unsupported parameter action".into()),
            }
        };
        let command = param[field]
            .as_str()
            .ok_or_else(|| format!("Parameter has no {field} command"))?;
        let output = run_in_group(
            command,
            plugin["dir"].as_str().unwrap_or_default(),
            environment(&home, &plugin),
            timeout,
            timeout_msg,
        )
        .await?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        let parsed = serde_json::from_str::<Value>(stdout.trim())
            .ok()
            .filter(Value::is_object)
            .or_else(|| {
                stdout
                    .lines()
                    .rev()
                    .find(|line| !line.trim().is_empty())
                    .and_then(|line| serde_json::from_str::<Value>(line.trim()).ok())
                    .filter(Value::is_object)
            });
        if kind == "plugin/param-action" {
            let (ok, message) = if let Some(obj) = parsed {
                let ok = obj["ok"].as_bool().unwrap_or(output.status.success());
                let message = text(&obj, "message")
                    .or_else(|| text(&obj, "status"))
                    .unwrap_or_default();
                (ok, message)
            } else {
                let ok = output.status.success();
                let fallback = if ok { stdout.as_ref() } else { stderr.as_ref() }
                    .lines()
                    .rev()
                    .find(|l| !l.trim().is_empty())
                    .or_else(|| stdout.lines().rev().find(|l| !l.trim().is_empty()))
                    .unwrap_or(if ok { "Done" } else { "Action failed" })
                    .trim()
                    .to_owned();
                (ok, fallback)
            };
            return Ok(envelope(
                "plugin/param-action/response",
                json!({
                    "requestId": request["requestId"],
                    "pluginId": id,
                    "name": name,
                    "action": field,
                    "ok": ok,
                    "message": message,
                }),
            ));
        }
        let (ok, installed, tone, status, detail) = if let Some(obj) = parsed {
            let ok = obj["ok"].as_bool().unwrap_or(output.status.success());
            let installed = obj["installed"].as_bool().unwrap_or(ok);
            let tone = match obj["tone"].as_str() {
                Some(t @ ("ready" | "warning" | "muted")) => t.to_owned(),
                _ => if ok { "ready" } else { "warning" }.to_owned(),
            };
            let status = text(&obj, "status").unwrap_or_default();
            let detail = text(&obj, "detail").unwrap_or_default();
            (ok, installed, tone, status, detail)
        } else {
            let ok = output.status.success();
            let line = if ok { stdout.as_ref() } else { stderr.as_ref() }
                .lines()
                .rev()
                .find(|l| !l.trim().is_empty())
                .unwrap_or(if ok { "Ready" } else { "Check failed" })
                .trim()
                .to_owned();
            (
                ok,
                ok,
                if ok { "ready" } else { "warning" }.to_owned(),
                line,
                String::new(),
            )
        };
        return Ok(envelope(
            "plugin/param-check/response",
            json!({
                "requestId": request["requestId"],
                "pluginId": id,
                "name": name,
                "ok": ok,
                "installed": installed,
                "tone": tone,
                "status": status,
                "detail": detail,
            }),
        ));
    }
    // The choices of a parameter, as its plugin says them now.
    if kind == "plugin/options" {
        let plugin = find(&home, id).ok_or("Unknown plugin")?;
        let name = request["name"].as_str().unwrap_or_default();
        // Its own, or one of a trigger's or an automation's when that is named.
        let asked_of = match (request["trigger"].as_str(), request["automation"].as_str()) {
            (Some(trigger), _) => {
                among_named(&plugin["triggers"], trigger).map(|found| &found["params"])
            }
            (_, Some(automation)) => {
                among_named(&plugin["automations"], automation).map(|found| &found["params"])
            }
            _ => Some(&plugin["params"]),
        };
        let param = asked_of
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .find(|param| param["name"] == name)
            .ok_or("Unknown parameter")?;
        let mut options: Vec<Value> = param["options"].as_array().cloned().unwrap_or_default();
        if let Some(command) = param["optionsFrom"].as_str() {
            let output = tokio::time::timeout(
                Duration::from_secs(30),
                crate::platform::sh(command)
                    .current_dir(plugin["dir"].as_str().unwrap_or_default())
                    .envs(environment(&home, &plugin))
                    .stdin(Stdio::null())
                    .kill_on_drop(true)
                    .output(),
            )
            .await
            .map_err(|_| "Took longer than 30s".to_owned())?
            .map_err(|error| error.to_string())?;
            if !output.status.success() {
                let said = String::from_utf8_lossy(&output.stderr);
                return Err(said
                    .lines()
                    .rev()
                    .find(|line| !line.trim().is_empty())
                    .unwrap_or("The plugin could not list them")
                    .trim()
                    .to_owned());
            }
            for line in String::from_utf8_lossy(&output.stdout).lines() {
                let line = line.trim();
                let said = serde_json::from_str::<Value>(line)
                    .ok()
                    .filter(Value::is_object)
                    .unwrap_or_else(|| json!(line));
                if let Some(option) = choice(&said)
                    && !options
                        .iter()
                        .any(|known| known["value"] == option["value"])
                {
                    options.push(option);
                }
            }
        }
        return Ok(envelope(
            "plugin/options/response",
            json!({"requestId":request["requestId"],"pluginId":id,"name":name,
                "trigger":request["trigger"],"automation":request["automation"],"options":options}),
        ));
    }
    let mut payload = match kind {
        "plugin/list" => json!({}),
        "plugin/add" => {
            let source = request["source"].as_str().ok_or("Missing source")?;
            json!({"plugin":shown(&home, add(&home, source).await?)})
        }
        // Its own settings as a line to hand on: the id, and each of the
        // integration's parameters as it stands here.
        "plugin/export" => {
            let plugin = find(&home, id).ok_or("Unknown plugin")?;
            let set = own(&home, id);
            let mut values = serde_json::Map::new();
            for param in plugin["params"].as_array().into_iter().flatten() {
                let name = param["name"].as_str().unwrap_or_default();
                let value = set
                    .get(name)
                    .and_then(Value::as_str)
                    .or(param["value"].as_str())
                    .unwrap_or_default();
                if !value.is_empty() {
                    values.insert(name.to_owned(), json!(value));
                }
            }
            if values.is_empty() {
                return Err("There is nothing set here to hand on".into());
            }
            use base64::Engine;
            let line = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .encode(json!({"id":id,"params":values}).to_string());
            json!({"config":format!("{EXPORTED}{line}")})
        }
        // A line of settings handed on, taken in: found wherever it is in
        // what was pasted, a message it came in saying more around it.
        "plugin/import" => {
            use base64::Engine;
            let handed: Value = request["config"]
                .as_str()
                .and_then(|pasted| pasted.split_once(EXPORTED))
                .map(|(_, line)| {
                    line.chars()
                        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
                        .collect::<String>()
                })
                .and_then(|line| {
                    base64::engine::general_purpose::URL_SAFE_NO_PAD
                        .decode(line)
                        .ok()
                })
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .ok_or("This is not an integration's settings")?;
            let wanted = handed["id"]
                .as_str()
                .filter(|wanted| named(wanted))
                .ok_or("This is not an integration's settings")?;
            // Its settings are why it is wanted: one that comes with
            // Aries and was put away is brought back, one turned off is
            // on again.
            if find(&home, wanted).is_none() {
                bring(&home, wanted)?;
            }
            find(&home, wanted).ok_or_else(|| {
                format!("These settings are for {wanted}, which is not here: add it first")
            })?;
            mark(&home, "off", wanted, false)?;
            let plugin = find(&home, wanted).ok_or("Unknown plugin")?;
            let mut values = own(&home, wanted);
            for (name, value) in handed["params"].as_object().into_iter().flatten() {
                // Only what it asks for itself.
                let asked = plugin["params"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|param| param["name"] == name.as_str());
                if asked && let Some(value) = value.as_str().filter(|value| !value.is_empty()) {
                    values.insert(name.clone(), json!(value));
                }
            }
            secluded(&data(&home, wanted))?;
            crate::state::write(
                &data(&home, wanted),
                "params.json",
                &serde_json::to_vec(&values).map_err(|error| error.to_string())?,
            )
            .map_err(|error| error.to_string())?;
            json!({"plugin":shown(&home, plugin)})
        }
        // The same and more as a file: the package itself, those it
        // counts on, the settings of each, and an automation set up
        // with it (`pack.rs`).
        "plugin/pack" => {
            let schedule = request["scheduleId"]
                .as_str()
                .map(|schedule| {
                    shared
                        .borrow()
                        .state
                        .schedules
                        .get(schedule)
                        .cloned()
                        .ok_or("Unknown automation")
                })
                .transpose()?;
            crate::pack::pack(
                &home,
                id,
                crate::pack::Settings::said(&request["settings"]),
                schedule.as_ref(),
            )?
        }
        // Such a file read, to be shown before any of it is installed.
        "plugin/unpack" => {
            use base64::Engine;
            let bytes = request["archive"]
                .as_str()
                .filter(|archive| archive.len() <= crate::pack::LIMIT * 4 / 3 + 4)
                .and_then(|archive| {
                    base64::engine::general_purpose::STANDARD
                        .decode(archive)
                        .ok()
                })
                .ok_or("This is not a file Aries made")?;
            crate::pack::unpack(&home, &bytes)?
        }
        // And installed, once whoever read what is in it said so.
        "plugin/install" => {
            json!({"installed":crate::pack::install(&home, request["token"].as_str().unwrap_or_default())?})
        }
        "plugin/discard" => {
            crate::pack::discard(&home, request["token"].as_str().unwrap_or_default())?;
            json!({})
        }
        "plugin/update" => {
            let plugin = find(&home, id).ok_or("Unknown plugin")?;
            // A linked folder is its author's to change.
            if plugin["source"] == "git" {
                git(
                    &["pull", "--ff-only"],
                    Path::new(plugin["dir"].as_str().unwrap_or_default()),
                )
                .await?;
            }
            json!({"plugin":find(&home, id).map(|plugin| shown(&home, plugin))})
        }
        // Its setup, for as long as a person takes to sign in.
        "plugin/setup" => {
            let plugin = find(&home, id).ok_or("Unknown plugin")?;
            let setup = plugin["setup"]
                .as_str()
                .ok_or("There is nothing to set up here")?;
            secluded(&data(&home, id))?;
            json!({"said":run(&home, &plugin, setup, Duration::from_secs(900)).await?})
        }
        // A parameter's value for this computer; an empty one goes back
        // to what the manifest gives.
        "plugin/set" => {
            let plugin = find(&home, id).ok_or("Unknown plugin")?;
            let mut values = own(&home, id);
            for (name, value) in request["values"].as_object().ok_or("Missing values")? {
                if !plugin["params"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|param| param["name"] == name.as_str())
                {
                    return Err(format!("{id} has no parameter {name} of its own"));
                }
                match value.as_str().filter(|value| !value.is_empty()) {
                    Some(value) => values.insert(name.clone(), json!(value)),
                    None => values.remove(name),
                };
            }
            secluded(&data(&home, id))?;
            crate::state::write(
                &data(&home, id),
                "params.json",
                &serde_json::to_vec(&values).map_err(|error| error.to_string())?,
            )
            .map_err(|error| error.to_string())?;
            json!({"plugin":shown(&home, plugin)})
        }
        // Off, it stays as it is and nothing of it runs.
        "plugin/enable" => {
            find(&home, id).ok_or("Unknown plugin")?;
            mark(&home, "off", id, request["enabled"] == false)?;
            json!({})
        }
        // Gone, with what it kept: one installed from the disk, one that
        // comes with Aries put away.
        "plugin/remove" => {
            let plugin = find(&home, id)
                .filter(|_| named(id))
                .ok_or("Unknown plugin")?;
            if plugin["source"] == "plugin" {
                return Err(format!(
                    "{} came with the plugin {}: it goes when that does",
                    plugin["name"].as_str().unwrap_or(id),
                    plugin["from"].as_str().unwrap_or_default()
                ));
            }
            // What a plugin brought goes with it.
            let with: Vec<String> = list(&home)
                .iter()
                .filter(|other| other["from"] == id)
                .filter_map(|other| other["id"].as_str().map(str::to_owned))
                .collect();
            let used = shared
                .borrow()
                .state
                .schedules
                .values()
                .filter(|schedule| {
                    std::iter::once(id)
                        .chain(with.iter().map(String::as_str))
                        .any(|gone| schedule["integration"] == gone || schedule["plugin"] == gone)
                })
                .count();
            if used > 0 {
                return Err(format!(
                    "{used} of the automations use this: delete them first"
                ));
            }
            if plugin["source"] == "builtin" {
                mark(&home, "away", id, true)?;
                mark(&home, "brought", id, false)?;
            } else {
                clear(&root(&home).join(id))?;
            }
            for gone in std::iter::once(id).chain(with.iter().map(String::as_str)) {
                mark(&home, "off", gone, false)?;
                clear(&data(&home, gone))?;
            }
            json!({})
        }
        // One that comes with Aries, brought back.
        "plugin/restore" => {
            if !named(id) {
                return Err("Unknown plugin".into());
            }
            bring(&home, id)?;
            find(&home, id).ok_or("Unknown plugin")?;
            json!({})
        }
        _ => return Err("Unknown plugin operation".into()),
    };
    // Each as it stands: whose it is set up as, and how many of the
    // schedules run it.
    let mut plugins = Vec::new();
    for plugin in list(&home) {
        let account = match plugin["status"].as_str() {
            Some(status) => run(&home, &plugin, status, Duration::from_secs(8))
                .await
                .ok(),
            None => None,
        };
        let id = plugin["id"].clone();
        let mut plugin = shown(&home, plugin);
        plugin["account"] = json!(account);
        let (mut uses, mut active) = (0, 0);
        for schedule in shared.borrow().state.schedules.values() {
            if schedule["integration"] == id || schedule["plugin"] == id {
                uses += 1;
                if schedule["status"] == "active" {
                    active += 1;
                }
            }
        }
        plugin["uses"] = json!(uses);
        plugin["active"] = json!(active);
        plugins.push(plugin);
    }
    // The integrations each plugin counts on, as they stand: there, and
    // ready to use.
    let ready: Vec<(String, String, bool)> = plugins
        .iter()
        .map(|plugin| {
            let filled = plugin["params"]
                .as_array()
                .into_iter()
                .flatten()
                .all(|param| param["filled"] == true);
            (
                plugin["id"].as_str().unwrap_or_default().to_owned(),
                plugin["name"].as_str().unwrap_or_default().to_owned(),
                plugin["error"].is_null()
                    && filled
                    && (plugin["setup"].is_null() || plugin["account"].is_string()),
            )
        })
        .collect();
    for plugin in plugins
        .iter_mut()
        .filter(|plugin| plugin["kind"] == "plugin")
    {
        let required: Vec<Value> = plugin["requires"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(|other| match ready.iter().find(|(id, ..)| id == other) {
                Some((id, name, ready)) => {
                    json!({"id":id,"name":name,"installed":true,"ready":ready})
                }
                None => json!({"id":other,"name":other,"installed":false,"ready":false}),
            })
            .collect();
        plugin["requires"] = json!(required);
    }
    payload["plugins"] = json!(plugins);
    payload["away"] = json!(away(&home));
    payload["requestId"] = request["requestId"].clone();
    Ok(envelope(&format!("{kind}/response"), payload))
}

#[cfg(test)]
mod tests {
    use super::{AUTOMATION, INTEGRATION, PLUGIN, hidden, list, named, read, usage};
    use serde_json::json;
    use std::{fs, path::Path};

    #[test]
    fn an_optional_one_that_comes_with_aries_is_put_away_until_brought_in() {
        let kept = json!({});
        assert!(!hidden(&kept, false, "hub"));
        assert!(hidden(&kept, true, "more"));
        let kept = json!({"brought":["more"]});
        assert!(!hidden(&kept, true, "more"));
        // Removed again: put away as any other is.
        let kept = json!({"away":["more","hub"]});
        assert!(hidden(&kept, true, "more"));
        assert!(hidden(&kept, false, "hub"));
    }

    #[tokio::test]
    async fn usage_is_read_from_those_that_are_there_and_on() {
        let home = tempfile::tempdir().unwrap();
        let entry = r#"{"providerId":"other","displayName":"Other","windows":[{"id":"weekly","label":"Weekly","usedPct":40}]}"#;
        let more = home.path().join("plugins/more");
        put(
            &more,
            INTEGRATION,
            r#"{"id":"more","usage":"cat read.json"}"#,
        );
        put(
            &more,
            "read.json",
            &format!(r#"{{"providers":[{entry},{{"windows":[]}}]}}"#),
        );
        // One that fails, and one that says something else, add nothing.
        put(
            &home.path().join("plugins/broken"),
            INTEGRATION,
            r#"{"id":"broken","usage":"exit 1"}"#,
        );
        put(
            &home.path().join("plugins/odd"),
            INTEGRATION,
            r#"{"id":"odd","usage":"echo hello"}"#,
        );
        let read = usage(home.path()).await;
        assert_eq!(read.len(), 1);
        assert_eq!(read[0]["providerId"], "other");
        assert_eq!(read[0]["windows"][0]["usedPct"], 40);
        // Turned off, it is not asked.
        fs::write(home.path().join("plugins.json"), r#"{"off":["more"]}"#).unwrap();
        assert!(usage(home.path()).await.is_empty());
    }

    /// `words` as the file `inside` of `dir`, the folders on the way made.
    fn put(dir: &Path, inside: &str, words: &str) {
        let file = dir.join(inside);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, words).unwrap();
    }

    #[test]
    fn an_integration_and_a_plugin_are_told_apart_by_their_manifests() {
        let home = tempfile::tempdir().unwrap();
        // An integration: a sign-in, something to use, and what it watches for.
        let hub = home.path().join("plugins/hub");
        put(
            &hub,
            INTEGRATION,
            r##"{"id":"hub","name":"Hub","setup":"./login","status":"./whoami","use":"./do",
                "interface":{"brandColor":"#24292f","logo":"./logo.png"},
                "params":[{"name":"token","secret":true}],
                "triggers":[{"id":"asked","label":"Someone asks","probe":"./probe","everyMs":60000,
                    "params":[{"name":"repos","type":"multi","optionsFrom":"./repos"}]}]}"##,
        );
        let integration = read(&hub, "hub").unwrap();
        assert_eq!(integration["kind"], "integration");
        assert_eq!(integration["triggers"][0]["probe"], "./probe");
        assert_eq!(integration["triggers"][0]["everyMs"], 60000);
        assert_eq!(integration["triggers"][0]["params"][0]["name"], "repos");
        assert_eq!(integration["params"][0]["name"], "token");
        assert!(integration["automations"].is_null());
        // How it is shown: its colour, and its picture once that is there
        // (a client is sent it whole, and never where it is).
        assert_eq!(integration["color"], "#24292f");
        assert!(integration["logo"].is_null());
        put(&hub, "logo.png", "not much of a picture");
        let integration = read(&hub, "hub").unwrap();
        assert!(integration["logo"].as_str().unwrap().ends_with("logo.png"));
        let shown = super::shown(home.path(), integration.clone());
        assert!(
            shown["icon"]
                .as_str()
                .unwrap()
                .starts_with("data:image/png;base64,")
        );
        assert!(shown.get("logo").is_none());
        // A plugin: what to do, started by an integration's trigger. Each
        // automation is a folder of its `automations`, as each skill is one
        // of its `skills`: the manifest lists neither.
        let watch = home.path().join("plugins/watch");
        put(
            &watch,
            PLUGIN,
            r#"{"id":"watch","name":"Watch","requires":["chat"]}"#,
        );
        put(
            &watch,
            "automations/review/prompt.md",
            "Review {{url}}. {{approve}}\n",
        );
        put(
            &watch,
            &format!("automations/review/{AUTOMATION}"),
            r#"{"trigger":"hub/asked","reply":"./reply","concurrency":2,
                "params":[{"name":"approve","type":"switch","prompt":{"yes":"Approve it.","no":"Only comment."}}]}"#,
        );
        // A folder there without one is no automation.
        fs::create_dir_all(watch.join("automations/notes")).unwrap();
        let plugin = read(&watch, "watch").unwrap();
        assert_eq!(plugin["kind"], "plugin");
        assert_eq!(plugin["automations"].as_array().unwrap().len(), 1);
        let automation = &plugin["automations"][0];
        assert_eq!(automation["id"], "review", "its folder's name");
        assert_eq!(automation["prompt"], "Review {{url}}. {{approve}}");
        assert_eq!(
            automation["name"], "Watch",
            "its plugin's name, without one of its own"
        );
        assert_eq!(automation["trigger"]["integration"], "hub");
        assert_eq!(automation["trigger"]["id"], "asked");
        assert_eq!(automation["reply"], "./reply");
        assert_eq!(automation["params"][0]["prompt"]["yes"], "Approve it.");
        // It counts on what it names, and on whose trigger starts it.
        assert_eq!(plugin["requires"], serde_json::json!(["chat", "hub"]));
        assert_eq!(plugin["skills"], serde_json::json!([]));
        assert_eq!(plugin["mcp"], serde_json::json!([]));
        assert!(super::claude_plugin(home.path(), &plugin).is_none());
        // A skill is a folder of its `skills` with a SKILL.md: there, it is brought.
        let skill = watch.join("skills/pair-up");
        put(
            &skill,
            "SKILL.md",
            "---\nname: pair-up\ndescription: \"Pairs an account with a person. Use when nobody is known.\"\n---\n\nFind them.\n",
        );
        put(&skill, "scripts/find", "#!/bin/sh\n");
        fs::create_dir_all(watch.join("skills/not-one")).unwrap();
        let plugin = read(&watch, "watch").unwrap();
        assert_eq!(plugin["skills"].as_array().unwrap().len(), 1);
        assert_eq!(plugin["skills"][0]["id"], "pair-up");
        assert_eq!(
            plugin["skills"][0]["description"],
            "Pairs an account with a person. Use when nobody is known."
        );
        // For an agent of Claude Code's they are a plugin of its own kind,
        // made in what this plugin keeps and never in its own folder.
        let made = super::claude_plugin(home.path(), &plugin).unwrap();
        assert_eq!(made, home.path().join("plugin-data/watch/claude-plugin"));
        let manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(made.join(".claude-plugin/plugin.json")).unwrap())
                .unwrap();
        assert_eq!(manifest["name"], "watch");
        assert!(made.join("skills/pair-up/SKILL.md").is_file());
        assert!(made.join("skills/pair-up/scripts/find").is_file());
        assert!(!made.join(".mcp.json").exists());
        assert!(!watch.join(".claude-plugin").exists());
        // What was taken out of the plugin is gone from the next agent's.
        fs::remove_dir_all(skill.join("scripts")).unwrap();
        super::claude_plugin(home.path(), &read(&watch, "watch").unwrap()).unwrap();
        assert!(!made.join("skills/pair-up/scripts").exists());
        assert!(super::claude_plugin(home.path(), &integration).is_none());
        assert!(plugin["triggers"].is_null());
        // The MCP servers it names in `.mcp.json` go the same way, what
        // they run found in the plugin's own folder.
        put(
            &watch,
            ".mcp.json",
            r#"{"mcpServers":{"tracker":{"command":"${CLAUDE_PLUGIN_ROOT}/serve","args":[]}}}"#,
        );
        let plugin = read(&watch, "watch").unwrap();
        assert_eq!(plugin["mcp"], serde_json::json!(["tracker"]));
        super::claude_plugin(home.path(), &plugin).unwrap();
        let servers: serde_json::Value =
            serde_json::from_slice(&fs::read(made.join(".mcp.json")).unwrap()).unwrap();
        assert_eq!(
            servers["mcpServers"]["tracker"]["command"],
            format!("{}/serve", watch.display())
        );
        // One that is Claude Code's plugin already is handed over as it is.
        put(&watch, ".claude-plugin/plugin.json", r#"{"name":"watch"}"#);
        assert_eq!(
            super::claude_plugin(home.path(), &plugin).unwrap(),
            watch.as_path()
        );
        // One that cannot be read is listed with why.
        let broken = home.path().join("plugins/broken");
        put(&broken, PLUGIN, "{");
        let all = list(home.path());
        assert_eq!(all.len(), 3);
        assert!(
            all.iter()
                .any(|plugin| plugin["id"] == "broken" && plugin["error"].is_string())
        );
        assert!(
            all.iter()
                .any(|plugin| plugin["id"] == "watch" && plugin["error"].is_null())
        );
    }

    #[test]
    fn a_plugin_written_as_they_were_before_says_what_to_change() {
        let home = tempfile::tempdir().unwrap();
        let old = home.path().join("plugins/old");
        // Before the two were told apart.
        put(
            &old,
            PLUGIN,
            r#"{"id":"old","setup":"./login","automation":{"prompt":"Do it","probe":"./probe"}}"#,
        );
        let error = read(&old, "old").unwrap_err();
        assert!(error.contains(INTEGRATION), "{error}");
        // Before each automation had a folder.
        put(
            &old,
            PLUGIN,
            r#"{"id":"old","automations":[{"trigger":"hub/asked","prompt":"Do it"}]}"#,
        );
        let error = read(&old, "old").unwrap_err();
        assert!(error.contains(AUTOMATION), "{error}");
        // A trigger is named with its integration.
        put(&old, PLUGIN, r#"{"id":"old"}"#);
        put(
            &old,
            &format!("automations/do/{AUTOMATION}"),
            r#"{"trigger":"asked","prompt":"Do it"}"#,
        );
        let error = read(&old, "old").unwrap_err();
        assert!(error.contains("integration/trigger"), "{error}");
        assert!(error.contains("automations/do/"), "{error}");
        // And in the folder of the name before.
        let older = home.path().join("plugins/older");
        put(&older, ".sophon-plugin/plugin.json", r#"{"id":"older"}"#);
        let error = read(&older, "older").unwrap_err();
        assert!(
            error.contains(".sophon-plugin/plugin.json") && error.contains(PLUGIN),
            "{error}"
        );
    }

    #[test]
    fn a_plugin_brings_integrations_unless_one_of_the_id_is_there_on_its_own() {
        let home = tempfile::tempdir().unwrap();
        let pack = home.path().join("plugins/pack");
        for brought in ["mail", "chat"] {
            put(
                &pack.join("integrations").join(brought),
                INTEGRATION,
                &format!(r#"{{"name":"{brought} of the pack","use":"./send"}}"#),
            );
        }
        put(&pack, PLUGIN, r#"{"id":"pack"}"#);
        put(
            &pack,
            &format!("automations/do/{AUTOMATION}"),
            r#"{"prompt":"Do it"}"#,
        );
        let own = home.path().join("plugins/chat");
        put(&own, INTEGRATION, r#"{"name":"Chat of my own"}"#);
        let all = list(home.path());
        let named_as = |id: &str| {
            all.iter()
                .find(|package| package["id"] == id)
                .unwrap_or_else(|| panic!("no {id}"))
        };
        assert_eq!(all.len(), 3);
        assert_eq!(named_as("mail")["source"], "plugin");
        assert_eq!(named_as("mail")["from"], "pack");
        assert_eq!(named_as("mail")["kind"], "integration");
        assert_eq!(named_as("chat")["name"], "Chat of my own");
        assert!(named_as("chat")["from"].is_null());
        // Off with its plugin.
        fs::write(home.path().join("plugins.json"), r#"{"off":["pack"]}"#).unwrap();
        let all = list(home.path());
        let mail = all.iter().find(|package| package["id"] == "mail").unwrap();
        assert_eq!(mail["enabled"], false);
    }

    /// The ones in this repository's `plugins`, as they are shipped.
    #[test]
    fn what_comes_with_aries_is_read_and_every_plugin_s_trigger_is_there() {
        let shipped = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins");
        let mut all = Vec::new();
        for entry in fs::read_dir(&shipped).unwrap().flatten() {
            if entry.path().is_dir() {
                let name = entry.file_name().to_str().unwrap().to_owned();
                all.push(
                    read(&entry.path(), &name).unwrap_or_else(|error| panic!("{name}: {error}")),
                );
            }
        }
        let integration = |id: &str| {
            all.iter()
                .find(|package| package["kind"] == "integration" && package["id"] == id)
        };
        assert!(integration("github").is_some() && integration("feishu").is_some());
        let plugins: Vec<_> = all
            .iter()
            .filter(|package| package["kind"] == "plugin")
            .collect();
        assert!(!plugins.is_empty());
        for plugin in plugins {
            for needed in plugin["requires"].as_array().unwrap() {
                assert!(integration(needed.as_str().unwrap()).is_some(), "{plugin}");
            }
            for automation in plugin["automations"].as_array().unwrap() {
                assert!(!automation["prompt"].as_str().unwrap().is_empty());
                let trigger = &automation["trigger"];
                let from = integration(trigger["integration"].as_str().unwrap()).unwrap();
                assert!(
                    super::among_named(&from["triggers"], trigger["id"].as_str().unwrap())
                        .is_some(),
                    "{trigger}"
                );
                // Each choice a prompt names is one the automation asks for.
                for param in automation["params"].as_array().unwrap() {
                    if param["prompt"].is_object() {
                        let name = format!(
                            "{{{{{}}}}}",
                            param["var"].as_str().or(param["name"].as_str()).unwrap()
                        );
                        assert!(
                            automation["prompt"].as_str().unwrap().contains(&name),
                            "{name}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn param_guide_and_check_command_are_sanitized_for_clients() {
        let parsed = super::params(
            &json!([
                {
                    "name": "ocr",
                    "type": "switch",
                    "label": "Enable OCR",
                    "value": false,
                    "check": "echo ok",
                    "install": "npm i -g @alibaba-group/open-code-review",
                    "remove": "npm uninstall -g @alibaba-group/open-code-review",
                    "guide": {
                        "installLabel": "Install ocr",
                        "removeLabel": "Remove ocr",
                        "commands": [
                            {"label": "Install", "command": "npm i -g @alibaba-group/open-code-review", "when": "missing"},
                            {"label": "Empty", "command": "   "}
                        ],
                        "docsUrl": "https://github.com/alibaba/open-code-review",
                        "docsLabel": "Docs"
                    }
                },
                {
                    "name": "bad_url",
                    "type": "switch",
                    "guide": {
                        "docsUrl": "javascript:alert(1)"
                    }
                }
            ]),
            "test.json",
        )
        .unwrap();
        assert_eq!(parsed[0]["check"], "echo ok");
        assert_eq!(
            parsed[0]["install"],
            "npm i -g @alibaba-group/open-code-review"
        );
        assert_eq!(
            parsed[0]["remove"],
            "npm uninstall -g @alibaba-group/open-code-review"
        );
        assert_eq!(parsed[0]["guide"]["commands"].as_array().unwrap().len(), 1);
        assert_eq!(parsed[0]["guide"]["commands"][0]["when"], "missing");
        assert_eq!(parsed[0]["guide"]["installLabel"], "Install ocr");
        assert_eq!(parsed[0]["guide"]["removeLabel"], "Remove ocr");
        assert_eq!(
            parsed[0]["guide"]["docsUrl"],
            "https://github.com/alibaba/open-code-review"
        );
        assert!(parsed[1]["guide"].is_null());

        let mut for_client = parsed[0].clone();
        super::asked(&mut for_client);
        assert_eq!(for_client["checkable"], true);
        assert_eq!(for_client["installable"], true);
        assert_eq!(for_client["removable"], true);
        assert!(for_client.get("check").is_none());
        assert!(for_client.get("install").is_none());
        assert!(for_client.get("remove").is_none());

        // Plain params without check/install/remove/guide keep the compact wire shape.
        let mut plain = parsed[1].clone();
        super::asked(&mut plain);
        assert!(plain.get("checkable").is_none());
        assert!(plain.get("installable").is_none());
        assert!(plain.get("removable").is_none());
        assert!(plain.get("guide").is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn param_command_timeout_kills_descendant_process_group() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("child.pid");
        let cmd = format!(
            "sleep 30 >/dev/null 2>&1 & echo $! > {}; wait",
            pid_file.display()
        );
        let err = super::run_in_group(
            &cmd,
            &dir.path().display().to_string(),
            Vec::new(),
            std::time::Duration::from_millis(400),
            "Timed out",
        )
        .await
        .unwrap_err();
        assert_eq!(err, "Timed out");
        let child_pid = fs::read_to_string(&pid_file)
            .expect("child pid recorded before timeout")
            .trim()
            .to_owned();
        assert!(!child_pid.is_empty());
        async fn assert_dead(pid: &str, label: &str) {
            let mut alive = true;
            for _ in 0..40 {
                let status = std::process::Command::new("kill")
                    .args(["-0", pid])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()
                    .unwrap();
                if !status.success() {
                    alive = false;
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
            assert!(!alive, "{label} pid {pid} survived process-group cleanup");
        }
        assert_dead(&child_pid, "shell descendant").await;

        // Exercise the real ocr_pr.py --install wrapper with a fake long-running npm
        // and verify cancellation kills both npm and its grandchild in the same group.
        let plugin_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../plugins/github-pr-watch");
        let fake_bin = dir.path().join("bin");
        fs::create_dir_all(&fake_bin).unwrap();
        let npm_pid_file = dir.path().join("npm.pid");
        let grand_pid_file = dir.path().join("grand.pid");
        let fake_npm = fake_bin.join("npm");
        fs::write(
            &fake_npm,
            format!(
                "#!/bin/sh\nsleep 30 >/dev/null 2>&1 &\ngrand=$!\necho \"$grand\" > {}.tmp && mv {}.tmp {}\necho \"$$\" > {}.tmp && mv {}.tmp {}\nwait\n",
                grand_pid_file.display(),
                grand_pid_file.display(),
                grand_pid_file.display(),
                npm_pid_file.display(),
                npm_pid_file.display(),
                npm_pid_file.display(),
            ),
        )
        .unwrap();
        let mut perms = fs::metadata(&fake_npm).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&fake_npm, perms).unwrap();

        let envs = vec![
            (
                "PATH".to_owned(),
                format!(
                    "{}:{}",
                    fake_bin.display(),
                    std::env::var("PATH").unwrap_or_default()
                ),
            ),
            ("OCR_PR_PATH_ONLY".to_owned(), "1".to_owned()),
            (
                "ARIES_PLUGIN_DATA".to_owned(),
                dir.path().display().to_string(),
            ),
        ];
        let plugin_dir_str = plugin_dir.display().to_string();

        // 1) Cancellation path: drop the in-flight future once fake npm + grandchild are live.
        let mut task = Box::pin(super::run_in_group(
            "python3 skills/pr-review-guide/scripts/ocr_pr.py --install",
            &plugin_dir_str,
            envs.clone(),
            std::time::Duration::from_secs(30),
            "Timed out",
        ));
        let ready = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                tokio::select! {
                    biased;
                    res = &mut task => panic!("ocr_pr.py --install exited early: {res:?}"),
                    _ = tokio::time::sleep(std::time::Duration::from_millis(25)) => {
                        if npm_pid_file.is_file() && grand_pid_file.is_file() {
                            break;
                        }
                    }
                }
            }
        })
        .await;
        assert!(ready.is_ok(), "fake npm did not start within 10s");
        let npm_pid = fs::read_to_string(&npm_pid_file).unwrap().trim().to_owned();
        let grand_pid = fs::read_to_string(&grand_pid_file)
            .unwrap()
            .trim()
            .to_owned();
        assert!(!npm_pid.is_empty() && !grand_pid.is_empty());

        drop(task);
        assert_dead(&npm_pid, "cancelled fake npm").await;
        assert_dead(&grand_pid, "cancelled fake npm grandchild").await;

        // 2) Deadline path: let run_in_group hit its timeout while fake npm + grandchild are live.
        fs::remove_file(&npm_pid_file).unwrap();
        fs::remove_file(&grand_pid_file).unwrap();
        let err = super::run_in_group(
            "python3 skills/pr-review-guide/scripts/ocr_pr.py --install",
            &plugin_dir_str,
            envs,
            std::time::Duration::from_millis(800),
            "Install timed out",
        )
        .await
        .unwrap_err();
        assert_eq!(err, "Install timed out");
        let npm_pid2 = fs::read_to_string(&npm_pid_file)
            .expect("fake npm wrote pid before deadline")
            .trim()
            .to_owned();
        let grand_pid2 = fs::read_to_string(&grand_pid_file)
            .expect("fake npm grandchild wrote pid before deadline")
            .trim()
            .to_owned();
        assert!(!npm_pid2.is_empty() && !grand_pid2.is_empty());
        assert_dead(&npm_pid2, "timed-out fake npm").await;
        assert_dead(&grand_pid2, "timed-out fake npm grandchild").await;
    }

    #[test]
    fn an_id_is_a_folder_s_name_and_no_path() {
        for id in ["feishu-pr-watch", "a.b_c", "X1"] {
            assert!(named(id), "{id}");
        }
        for id in ["", "..", ".hidden", "a/b", "a b", "../x"] {
            assert!(!named(id), "{id}");
        }
    }

    #[tokio::test]
    async fn todo_action_preview_requires_declared_preview_command_and_classifies_errors() {
        let home = tempfile::tempdir().unwrap();
        let plugin_dir = home.path().join("plugins").join("demo-todo-plugin");
        let meta = plugin_dir.join(".aries-plugin");
        fs::create_dir_all(&meta).unwrap();
        fs::write(
            meta.join("plugin.json"),
            serde_json::to_vec_pretty(&json!({
                "id": "demo-todo-plugin",
                "name": "Demo Todo Plugin",
                "version": "0.1.0",
                "todoActions": {
                    "no-preview": {
                        "label": "No Preview",
                        "command": "echo '{\"ok\":true,\"ran\":\"command\"}'"
                    },
                    "uncertain-send": {
                        "label": "Uncertain Send",
                        "previewCommand": "echo '{\"ok\":true,\"channel\":\"demo\",\"destination\":\"u1\",\"text\":\"hi\"}'",
                        "command": "echo '{\"ok\":false,\"uncertain\":true,\"message\":\"timed out\"}'; exit 1"
                    },
                    "definite-fail": {
                        "label": "Definite Fail",
                        "previewCommand": "echo '{\"ok\":true,\"channel\":\"demo\",\"destination\":\"u1\",\"text\":\"hi\"}'",
                        "command": "echo '{\"ok\":false,\"message\":\"invalid recipient\"}'; exit 1"
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        // Client-facing summary strips internal `command` and `previewCommand`.
        let summary = super::shown(
            home.path(),
            super::find(home.path(), "demo-todo-plugin").unwrap(),
        );
        assert!(summary["todoActions"]["uncertain-send"]["command"].is_null());
        assert!(summary["todoActions"]["uncertain-send"]["previewCommand"].is_null());
        assert_eq!(summary["todoActions"]["uncertain-send"]["hasPreview"], true);
        assert_eq!(summary["todoActions"]["no-preview"]["hasPreview"], false);

        // Action lacking `previewCommand` is rejected before executing `command`.
        let err = super::run_todo_action_preview(
            home.path(),
            "demo-todo-plugin",
            "no-preview",
            &json!({}),
        )
        .await
        .unwrap_err();
        assert!(err.contains("previewCommand"), "unexpected error: {err}");

        // Action with `previewCommand` executes read-only preview cleanly.
        let prev = super::run_todo_action_preview(
            home.path(),
            "demo-todo-plugin",
            "uncertain-send",
            &json!({}),
        )
        .await
        .unwrap();
        assert_eq!(prev["destination"], "u1");

        // Delivery errors are strictly classified into Uncertain vs Definite.
        let uncertain = super::run_todo_action(
            home.path(),
            "demo-todo-plugin",
            "uncertain-send",
            &json!({}),
        )
        .await
        .unwrap_err();
        assert!(matches!(uncertain, super::TodoActionError::Uncertain(_)));

        let definite =
            super::run_todo_action(home.path(), "demo-todo-plugin", "definite-fail", &json!({}))
                .await
                .unwrap_err();
        assert!(matches!(definite, super::TodoActionError::Definite(_)));
    }

    #[test]
    fn find_matches_list_for_direct_and_plugin_nested_integrations() {
        let home = tempfile::tempdir().unwrap();
        let plug_a = home.path().join("plugins/plug-a");
        fs::create_dir_all(plug_a.join(".aries-plugin")).unwrap();
        fs::write(
            plug_a.join(".aries-plugin/plugin.json"),
            json!({"id": "plug-a", "name": "Plug A"}).to_string(),
        )
        .unwrap();
        let nested = plug_a.join("integrations/sub-int");
        fs::create_dir_all(nested.join(".aries-plugin")).unwrap();
        fs::write(
            nested.join(".aries-plugin/integration.json"),
            json!({"id": "sub-int", "name": "Sub Integration"}).to_string(),
        )
        .unwrap();

        let listed = super::list(home.path());
        for id in ["plug-a", "sub-int"] {
            let expected = listed.iter().find(|p| p["id"] == id).cloned();
            let actual = super::find(home.path(), id);
            assert_eq!(actual, expected, "find({id}) must match list()");
        }
        assert!(super::find(home.path(), "does-not-exist").is_none());

        // Standalone installed integration overrides the plugin-nested one of the same id.
        let standalone = home.path().join("plugins/sub-int");
        fs::create_dir_all(standalone.join(".aries-plugin")).unwrap();
        fs::write(
            standalone.join(".aries-plugin/integration.json"),
            json!({"id": "sub-int", "name": "Standalone Sub"}).to_string(),
        )
        .unwrap();
        let found = super::find(home.path(), "sub-int").unwrap();
        assert_eq!(found["name"], "Standalone Sub");
        assert_eq!(found["source"], "file");
        assert!(found["from"].is_null());
    }

    #[tokio::test]
    async fn read_capped_bounds_memory_while_draining_to_eof() {
        let big = vec![b'x'; 64 * 1024];
        let captured = super::read_capped(std::io::Cursor::new(big), 4096).await;
        assert_eq!(captured.len(), 4096);
        assert!(captured.iter().all(|&b| b == b'x'));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_cmd_in_group_kills_grandchild_on_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("grandchild.pid");
        let script = format!("sleep 30 & echo $! > '{}'; wait", pid_file.display());
        let cmd = crate::platform::sh(&script);
        let res = super::run_cmd_in_group_outcome(
            cmd,
            dir.path().to_str().unwrap(),
            Vec::new(),
            None,
            std::time::Duration::from_millis(250),
            "Timed out",
        )
        .await;
        assert!(matches!(res, Err(super::RunGroupError::Timeout(_))));
        if let Ok(raw) = fs::read_to_string(&pid_file)
            && let Ok(gpid) = raw.trim().parse::<i32>()
            && gpid > 0
        {
            // Give the kernel a brief moment to reap the killed grandchild.
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            unsafe extern "C" {
                fn kill(pid: std::ffi::c_int, sig: std::ffi::c_int) -> std::ffi::c_int;
            }
            let alive = unsafe { kill(gpid, 0) } == 0;
            assert!(
                !alive,
                "grandchild pid {gpid} should have been killed with process group"
            );
        }
    }
}
