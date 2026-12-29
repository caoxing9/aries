//! The MCP servers the agents have, seen and changed in one place.
//!
//! An agent keeps its user-wide servers in a file of its own, each in its
//! own words: Claude in `~/.claude.json`, Codex in `~/.codex/config.toml`,
//! the Gemini CLI in `~/.gemini/settings.json`, Grok in
//! `~/.grok/config.toml`, and Antigravity, in Aries, in its profile's
//! `config/mcp_config.json`. Each is read into one shape (`Server`) and
//! written back in the agent's, its other settings, and a server's fields
//! Aries does not know, left as they were; a file is copied aside before it
//! is changed (`mcp-backup`).
//!
//! A secret is best written `${NAME}` with its value among Aries's
//! variables, which every agent is started with: Claude, Gemini and Grok
//! read the reference themselves, Codex takes it as a variable passed on
//! (`env_vars`, `env_http_headers`, `bearer_token_env_var`), and Antigravity
//! reads none, so a server needing one is not written for it. A value that
//! looks secret is shown masked and kept when it comes back so.
//!
//! What magpie wrote into an agent is magpie's: shown, never changed.

use crate::host::envelope;
use crate::magpie::Magpie;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
};

/// The agents, in the order they are shown.
const AGENTS: [&str; 5] = ["claude", "codex", "gemini", "antigravity", "grok"];

/// What a value said to be secret is shown as, and kept as when it comes back.
pub const MASK: &str = "••••••";

/// A server as every agent has it.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Server {
    /// `stdio`, `http` (streamable) or `sse`.
    pub transport: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub url: String,
    pub headers: BTreeMap<String, String>,
}

/// A file an agent keeps its servers in.
#[derive(Clone, Debug)]
struct File {
    agent: &'static str,
    path: PathBuf,
    /// The agent's usual one, not an account's of its own: magpie writes there.
    usual: bool,
}

fn user_home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default()
}

fn toml_file(agent: &str) -> bool {
    matches!(agent, "codex" | "grok")
}

/// Every file the agents keep their servers in: each's usual one, and those
/// of accounts in folders of their own (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
/// an Antigravity profile).
fn files(user: &Path, providers: &Value) -> Vec<File> {
    let mut found = vec![
        File {
            agent: "claude",
            path: user.join(".claude.json"),
            usual: true,
        },
        File {
            agent: "codex",
            path: user.join(".codex/config.toml"),
            usual: true,
        },
        File {
            agent: "gemini",
            path: user.join(".gemini/settings.json"),
            usual: true,
        },
        File {
            agent: "grok",
            path: user.join(".grok/config.toml"),
            usual: true,
        },
    ];
    let mut antigravity = Vec::new();
    for (name, settings) in providers.as_object().into_iter().flatten() {
        let env = |key: &str| {
            settings
                .pointer(&format!("/env/{key}"))
                .and_then(Value::as_str)
                .filter(|dir| !dir.is_empty())
                .map(PathBuf::from)
        };
        match crate::provider::family(name, settings) {
            Some("claude") => {
                if let Some(dir) = env("CLAUDE_CONFIG_DIR") {
                    found.push(File {
                        agent: "claude",
                        path: dir.join(".claude.json"),
                        usual: false,
                    });
                }
            }
            Some("codex") => {
                if let Some(dir) = env("CODEX_HOME") {
                    found.push(File {
                        agent: "codex",
                        path: dir.join("config.toml"),
                        usual: false,
                    });
                }
            }
            Some("antigravity") => {
                let dir = env("GEMINI_HOME").unwrap_or_else(|| {
                    user.join(crate::provider::ops::transcript::antigravity_default_home())
                });
                antigravity.push(dir.join("config/mcp_config.json"));
            }
            _ => {}
        }
    }
    if antigravity.is_empty() {
        antigravity.push(
            user.join(crate::provider::ops::transcript::antigravity_default_home())
                .join("config/mcp_config.json"),
        );
    }
    found.extend(antigravity.into_iter().map(|path| File {
        agent: "antigravity",
        path,
        usual: false,
    }));
    let mut seen = Vec::new();
    found.retain(|file| {
        let real = file
            .path
            .canonicalize()
            .unwrap_or_else(|_| file.path.clone());
        if seen.contains(&real) {
            return false;
        }
        seen.push(real);
        true
    });
    found.sort_by_key(|file| AGENTS.iter().position(|a| *a == file.agent));
    found
}

/// Whether the agent is on this Mac: a file of its, its folder, or an
/// account of it in Aries.
fn present(user: &Path, providers: &Value, agent: &str, files: &[File]) -> bool {
    let folder = match agent {
        "claude" => Some(".claude"),
        "codex" => Some(".codex"),
        "grok" => Some(".grok"),
        _ => None,
    };
    files.iter().any(|f| {
        f.agent == agent
            && (f.path.is_file() || (!f.usual && f.path.parent().is_some_and(Path::is_dir)))
    }) || folder.is_some_and(|dir| user.join(dir).is_dir())
        || providers
            .as_object()
            .into_iter()
            .flatten()
            .any(|(name, settings)| crate::provider::family(name, settings) == Some(agent))
}

// ---- Reading ----------------------------------------------------------------

fn toml_json(value: &toml_edit::Value) -> Value {
    match value {
        toml_edit::Value::String(s) => json!(s.value()),
        toml_edit::Value::Integer(n) => json!(n.value()),
        toml_edit::Value::Float(n) => json!(n.value()),
        toml_edit::Value::Boolean(b) => json!(b.value()),
        toml_edit::Value::Datetime(d) => json!(d.value().to_string()),
        toml_edit::Value::Array(a) => Value::Array(a.iter().map(toml_json).collect()),
        toml_edit::Value::InlineTable(t) => Value::Object(
            t.iter()
                .map(|(k, v)| (k.to_owned(), toml_json(v)))
                .collect(),
        ),
    }
}

fn item_json(item: &toml_edit::Item) -> Value {
    match item {
        toml_edit::Item::Value(value) => toml_json(value),
        toml_edit::Item::Table(t) => Value::Object(
            t.iter()
                .map(|(k, v)| (k.to_owned(), item_json(v)))
                .collect(),
        ),
        toml_edit::Item::ArrayOfTables(a) => Value::Array(
            a.iter()
                .map(|t| {
                    Value::Object(
                        t.iter()
                            .map(|(k, v)| (k.to_owned(), item_json(v)))
                            .collect(),
                    )
                })
                .collect(),
        ),
        toml_edit::Item::None => Value::Null,
    }
}

/// The servers in a file, as the agent writes them; none when it is not there.
fn entries(file: &File) -> Result<Map<String, Value>, String> {
    let Ok(text) = fs::read_to_string(&file.path) else {
        return Ok(Map::new());
    };
    if toml_file(file.agent) {
        let doc: toml_edit::DocumentMut = text
            .parse()
            .map_err(|e| format!("{} is not TOML Aries can read: {e}", file.path.display()))?;
        return Ok(match doc.get("mcp_servers").map(item_json) {
            Some(Value::Object(servers)) => servers,
            _ => Map::new(),
        });
    }
    if text.trim().is_empty() {
        return Ok(Map::new());
    }
    let doc: Value = serde_json::from_str(&text)
        .map_err(|e| format!("{} is not JSON Aries can read: {e}", file.path.display()))?;
    Ok(doc["mcpServers"].as_object().cloned().unwrap_or_default())
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn pairs(value: &Value) -> BTreeMap<String, String> {
    value
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned())))
        .collect()
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().trim().to_owned()
}

/// A server as the agent writes it, in the one shape; whether it is on.
fn parse(agent: &str, entry: &Value) -> (Server, bool) {
    let mut server = Server {
        command: text(&entry["command"]),
        args: strings(&entry["args"]),
        env: pairs(&entry["env"]),
        headers: pairs(&entry["headers"]),
        ..Server::default()
    };
    let enabled = entry["enabled"] != false && entry["disabled"] != true;
    let kind = entry["type"].as_str().unwrap_or_default();
    match agent {
        "claude" => server.url = text(&entry["url"]),
        "codex" => {
            server.url = text(&entry["url"]);
            server.headers = pairs(&entry["http_headers"]);
            for name in strings(&entry["env_vars"]) {
                server.env.insert(name.clone(), format!("${{{name}}}"));
            }
            for (header, var) in pairs(&entry["env_http_headers"]) {
                server.headers.insert(header, format!("${{{var}}}"));
            }
            if let Some(var) = entry["bearer_token_env_var"].as_str() {
                server
                    .headers
                    .insert("Authorization".into(), format!("Bearer ${{{var}}}"));
            }
        }
        "gemini" => {
            let http = text(&entry["httpUrl"]);
            if !http.is_empty() {
                server.url = http;
                server.transport = "http".into();
            } else {
                server.url = text(&entry["url"]);
                server.transport = if kind == "http" { "http" } else { "sse" }.into();
            }
        }
        "antigravity" => {
            let url = text(&entry["serverUrl"]);
            server.url = if url.is_empty() {
                text(&entry["url"])
            } else {
                url
            };
        }
        _ => server.url = text(&entry["url"]),
    }
    if server.url.is_empty() {
        server.transport = "stdio".into();
        server.url.clear();
        server.headers.clear();
    } else {
        if server.transport.is_empty() {
            server.transport = if kind == "sse" { "sse" } else { "http" }.into();
        }
        server.command.clear();
        server.args.clear();
        server.env.clear();
    }
    (server, enabled)
}

// ---- Writing ----------------------------------------------------------------

/// `NAME` of a value that is all `${NAME}` (or `$NAME`).
fn whole_ref(value: &str) -> Option<&str> {
    let name = value
        .strip_prefix("${")
        .and_then(|rest| rest.strip_suffix('}'))
        .or_else(|| value.strip_prefix('$'))?;
    (!name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
        .then_some(name)
}

fn has_ref(value: &str) -> bool {
    value.contains("${")
}

/// Why `server` cannot be written for `agent`, if it cannot.
pub fn unsupported(agent: &str, server: &Server) -> Option<String> {
    entry(agent, server).err()
}

/// The fields of a server Aries writes for `agent`: the rest of an entry is
/// left as it was.
fn owned_keys(agent: &str) -> &'static [&'static str] {
    match agent {
        "claude" => &["type", "command", "args", "env", "url", "headers"],
        "codex" => &[
            "command",
            "args",
            "env",
            "env_vars",
            "url",
            "http_headers",
            "env_http_headers",
            "bearer_token_env_var",
        ],
        "gemini" => &[
            "type", "command", "args", "env", "url", "httpUrl", "headers",
        ],
        "antigravity" => &[
            "type",
            "command",
            "args",
            "env",
            "url",
            "serverUrl",
            "headers",
        ],
        _ => &["command", "args", "env", "url", "headers"],
    }
}

/// `server` as `agent` writes it, or why it cannot be.
fn entry(agent: &str, server: &Server) -> Result<Map<String, Value>, String> {
    let mut out = Map::new();
    let stdio = server.transport == "stdio";
    let sse = server.transport == "sse";
    let refs = server
        .env
        .values()
        .chain(server.headers.values())
        .any(|v| has_ref(v) || whole_ref(v).is_some());
    match agent {
        "codex" | "grok" if sse => {
            return Err(format!("{} has no SSE servers", label(agent)));
        }
        "antigravity" if refs => {
            return Err("Antigravity cannot read a ${NAME} from Aries's variables".into());
        }
        _ => {}
    }
    if stdio {
        out.insert("command".into(), json!(server.command));
        out.insert("args".into(), json!(server.args));
        if agent == "claude" {
            out.insert("type".into(), json!("stdio"));
        }
        if agent == "codex" {
            let mut env = Map::new();
            let mut passed = Vec::new();
            for (key, value) in &server.env {
                match whole_ref(value) {
                    Some(var) if var == key => passed.push(json!(key)),
                    Some(_) => {
                        return Err(format!(
                            "Codex passes a variable on only by its own name: {key}"
                        ));
                    }
                    None if has_ref(value) => {
                        return Err(format!("Codex cannot put a ${{NAME}} inside {key}"));
                    }
                    None => {
                        env.insert(key.clone(), json!(value));
                    }
                }
            }
            if !env.is_empty() {
                out.insert("env".into(), Value::Object(env));
            }
            if !passed.is_empty() {
                out.insert("env_vars".into(), Value::Array(passed));
            }
        } else if !server.env.is_empty() {
            out.insert("env".into(), json!(server.env));
        }
        return Ok(out);
    }
    let headers = json!(server.headers);
    match agent {
        "claude" => {
            out.insert("type".into(), json!(server.transport));
            out.insert("url".into(), json!(server.url));
        }
        "gemini" => {
            out.insert(
                (if sse { "url" } else { "httpUrl" }).into(),
                json!(server.url),
            );
        }
        "antigravity" => {
            out.insert("serverUrl".into(), json!(server.url));
            if sse {
                out.insert("type".into(), json!("sse"));
            }
        }
        "codex" => {
            out.insert("url".into(), json!(server.url));
            let (mut plain, mut passed) = (Map::new(), Map::new());
            for (key, value) in &server.headers {
                let bearer = value.strip_prefix("Bearer ").and_then(whole_ref);
                if let Some(var) = whole_ref(value) {
                    passed.insert(key.clone(), json!(var));
                } else if let (Some(var), true) =
                    (bearer, key.eq_ignore_ascii_case("authorization"))
                {
                    out.insert("bearer_token_env_var".into(), json!(var));
                } else if has_ref(value) {
                    return Err(format!("Codex cannot put a ${{NAME}} inside {key}"));
                } else {
                    plain.insert(key.clone(), json!(value));
                }
            }
            if !plain.is_empty() {
                out.insert("http_headers".into(), Value::Object(plain));
            }
            if !passed.is_empty() {
                out.insert("env_http_headers".into(), Value::Object(passed));
            }
            return Ok(out);
        }
        _ => {
            out.insert("url".into(), json!(server.url));
        }
    }
    if !server.headers.is_empty() {
        out.insert("headers".into(), headers);
    }
    Ok(out)
}

fn label(agent: &str) -> &'static str {
    match agent {
        "claude" => "Claude",
        "codex" => "Codex",
        "gemini" => "The Gemini CLI",
        "antigravity" => "Antigravity",
        _ => "Grok",
    }
}

fn json_toml(value: &Value) -> toml_edit::Value {
    match value {
        Value::Bool(b) => (*b).into(),
        Value::Number(n) => match n.as_i64() {
            Some(i) => i.into(),
            None => n.as_f64().unwrap_or_default().into(),
        },
        Value::Array(items) => {
            let mut array = toml_edit::Array::new();
            for item in items {
                array.push(json_toml(item));
            }
            array.into()
        }
        Value::Object(map) => {
            let mut table = toml_edit::InlineTable::new();
            for (k, v) in map {
                table.insert(k, json_toml(v));
            }
            table.into()
        }
        Value::String(s) => s.as_str().into(),
        Value::Null => "".into(),
    }
}

/// A change to one server in a file: written as the agent writes it, or
/// taken away.
enum Change<'a> {
    Put(&'a str, Map<String, Value>),
    Take(&'a str),
}

/// Writes `bytes` over `path`, or where a link at it goes, with its
/// permissions (a new file is the user's alone).
fn replace(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let path = path.canonicalize().unwrap_or_else(|_| path.to_owned());
    let dir = path.parent().ok_or("No folder")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    file.write_all(bytes).map_err(|e| e.to_string())?;
    if let Ok(meta) = fs::metadata(&path) {
        let _ = fs::set_permissions(file.path(), meta.permissions());
    }
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(&path).map_err(|e| e.to_string())?;
    Ok(())
}

/// Applies `changes` to a file, copying it aside first (once a request).
fn change(file: &File, changes: &[Change], aside: &Path) -> Result<(), String> {
    let old = fs::read_to_string(&file.path).ok();
    let bytes = if toml_file(file.agent) {
        let mut doc: toml_edit::DocumentMut = old
            .as_deref()
            .unwrap_or_default()
            .parse()
            .map_err(|e| format!("{} is not TOML Aries can read: {e}", file.path.display()))?;
        if doc
            .get("mcp_servers")
            .and_then(toml_edit::Item::as_table_like)
            .is_none()
        {
            let mut table = toml_edit::Table::new();
            table.set_implicit(true);
            doc.insert("mcp_servers", toml_edit::Item::Table(table));
        }
        let servers = doc["mcp_servers"]
            .as_table_like_mut()
            .ok_or("mcp_servers is not a table")?;
        for change in changes {
            match change {
                Change::Take(name) => {
                    servers.remove(name);
                }
                Change::Put(name, fields) => {
                    if servers
                        .get(name)
                        .and_then(toml_edit::Item::as_table_like)
                        .is_none()
                    {
                        servers.insert(name, toml_edit::Item::Table(toml_edit::Table::new()));
                    }
                    let entry = servers
                        .get_mut(name)
                        .and_then(toml_edit::Item::as_table_like_mut)
                        .ok_or("Not a table")?;
                    for key in owned_keys(file.agent) {
                        entry.remove(key);
                    }
                    for (key, value) in fields {
                        entry.insert(key, toml_edit::Item::Value(json_toml(value)));
                    }
                }
            }
        }
        doc.to_string().into_bytes()
    } else {
        let mut doc: Value = match old.as_deref().map(str::trim) {
            None | Some("") => json!({}),
            Some(text) => serde_json::from_str(text)
                .map_err(|e| format!("{} is not JSON Aries can read: {e}", file.path.display()))?,
        };
        if !doc.is_object() {
            return Err(format!("{} is not a JSON object", file.path.display()));
        }
        if !doc["mcpServers"].is_object() {
            doc["mcpServers"] = json!({});
        }
        let servers = doc["mcpServers"].as_object_mut().unwrap();
        for change in changes {
            match change {
                Change::Take(name) => {
                    servers.shift_remove(*name);
                }
                Change::Put(name, fields) => {
                    let entry = servers.entry(name.to_string()).or_insert_with(|| json!({}));
                    if !entry.is_object() {
                        *entry = json!({});
                    }
                    let entry = entry.as_object_mut().unwrap();
                    for key in owned_keys(file.agent) {
                        entry.shift_remove(*key);
                    }
                    entry.extend(fields.clone());
                }
            }
        }
        let mut text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
        text.push('\n');
        text.into_bytes()
    };
    if old.as_deref().map(str::as_bytes) == Some(bytes.as_slice()) {
        return Ok(());
    }
    if let Some(old) = &old {
        fs::create_dir_all(aside).map_err(|e| e.to_string())?;
        let user = user_home();
        let shown = file
            .path
            .strip_prefix(&user)
            .unwrap_or(&file.path)
            .to_string_lossy()
            .replace('/', "_");
        let kept = aside.join(shown.trim_start_matches('_'));
        if !kept.exists() {
            fs::write(&kept, old).map_err(|e| e.to_string())?;
        }
    }
    replace(&file.path, &bytes)
}

// ---- Seeing them all ----------------------------------------------------------

/// The servers each file has, read once for a request.
struct Seen {
    files: Vec<File>,
    servers: Vec<Map<String, Value>>,
    magpie: Magpie,
}

impl Seen {
    fn read(user: &Path, providers: &Value) -> Result<Self, String> {
        let files = files(user, providers);
        let servers = files.iter().map(entries).collect::<Result<_, _>>()?;
        Ok(Self {
            files,
            servers,
            magpie: Magpie::here(user),
        })
    }

    /// `agent`'s server `name`, from the first of its files that has it.
    fn of(&self, agent: &str, name: &str) -> Option<(Server, bool)> {
        self.files
            .iter()
            .zip(&self.servers)
            .find(|(file, servers)| file.agent == agent && servers.contains_key(name))
            .map(|(file, servers)| parse(file.agent, &servers[name]))
    }

    /// Whether magpie wrote `name` into `file`.
    fn magpies(&self, file: &File, name: &str) -> bool {
        file.usual && self.magpie.has_server(file.agent, name)
    }

    fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = self
            .servers
            .iter()
            .flat_map(|s| s.keys().cloned())
            .collect();
        names.sort_by_key(|n| n.to_lowercase());
        names.dedup();
        names
    }

    /// `name` as most agents have it, the first of them when as many have
    /// each.
    fn main(&self, name: &str) -> Option<(Server, &'static str)> {
        let mut found: Vec<(Server, &'static str, usize)> = Vec::new();
        for agent in AGENTS {
            if let Some((server, _)) = self.of(agent, name) {
                match found.iter_mut().find(|(s, _, _)| *s == server) {
                    Some(same) => same.2 += 1,
                    None => found.push((server, agent, 1)),
                }
            }
        }
        let most = found.iter().map(|f| f.2).max()?;
        found
            .into_iter()
            .find(|f| f.2 == most)
            .map(|(s, a, _)| (s, a))
    }
}

fn secret(key: &str) -> bool {
    let key = key.to_ascii_uppercase();
    [
        "KEY",
        "TOKEN",
        "SECRET",
        "PASSW",
        "AUTH",
        "CREDENTIAL",
        "COOKIE",
        "SESSION",
        "PRIVATE",
    ]
    .iter()
    .any(|word| key.contains(word))
}

/// The server as shown: values that look secret masked, references not.
pub fn masked(server: &Server) -> Server {
    let mut shown = server.clone();
    for (key, value) in shown.env.iter_mut().chain(shown.headers.iter_mut()) {
        if secret(key) && !value.is_empty() && !has_ref(value) && whole_ref(value).is_none() {
            *value = MASK.into();
        }
    }
    shown
}

fn listed(user: &Path, providers: &Value) -> Result<Value, String> {
    let seen = Seen::read(user, providers)?;
    let agents: Vec<Value> = AGENTS
        .iter()
        .map(|agent| {
            let files: Vec<String> = seen
                .files
                .iter()
                .filter(|f| f.agent == *agent)
                .map(|f| match f.path.strip_prefix(user) {
                    Ok(rest) => format!("~/{}", rest.display()),
                    Err(_) => f.path.display().to_string(),
                })
                .collect();
            json!({"id": agent, "present": present(user, providers, agent, &seen.files), "files": files})
        })
        .collect();
    let servers: Vec<Value> = seen
        .names()
        .into_iter()
        .filter_map(|name| {
            let (main, _) = seen.main(&name)?;
            let mut each = Map::new();
            let mut magpie_any = false;
            for agent in AGENTS {
                let magpie = seen.files.iter().any(|f| f.agent == agent && seen.magpies(f, &name));
                magpie_any |= magpie;
                let mut about = match seen.of(agent, &name) {
                    Some((server, enabled)) => {
                        let mut about = json!({"has": true, "same": server == main, "enabled": enabled});
                        if server != main {
                            about["server"] = json!(masked(&server));
                        }
                        about
                    }
                    None => json!({"has": false}),
                };
                about["magpie"] = json!(magpie);
                if let Some(why) = unsupported(agent, &main) {
                    about["why"] = json!(why);
                }
                each.insert(agent.to_string(), about);
            }
            Some(json!({"name": name, "server": masked(&main), "magpie": magpie_any, "agents": each}))
        })
        .collect();
    Ok(json!({"agents": agents, "servers": servers}))
}

// ---- Changing them ------------------------------------------------------------

/// A name every agent takes for a server.
fn usable(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn checked(server: &Server) -> Result<Server, String> {
    let mut server = server.clone();
    server.command = server.command.trim().to_owned();
    server.url = server.url.trim().to_owned();
    server.env.retain(|k, _| !k.trim().is_empty());
    server.headers.retain(|k, _| !k.trim().is_empty());
    match server.transport.as_str() {
        "stdio" => {
            if server.command.is_empty() {
                return Err("A command to run is needed".into());
            }
            server.url.clear();
            server.headers.clear();
        }
        "http" | "sse" => {
            if !(server.url.starts_with("https://") || server.url.starts_with("http://")) {
                return Err("The URL starts with https:// or http://".into());
            }
            server.command.clear();
            server.args.clear();
            server.env.clear();
        }
        _ => return Err("Not a kind of server".into()),
    }
    Ok(server)
}

/// The values that came back masked put back as they were, from `name` as
/// the agents have it.
fn unmasked(seen: &Seen, name: &str, server: &mut Server) -> Result<(), String> {
    let known: Vec<Server> = AGENTS
        .iter()
        .filter_map(|a| seen.of(a, name))
        .map(|(s, _)| s)
        .collect();
    let find = |key: &str, header: bool| {
        known.iter().find_map(|s| {
            let map = if header { &s.headers } else { &s.env };
            map.get(key).filter(|v| v.as_str() != MASK).cloned()
        })
    };
    for (header, map) in [(false, &mut server.env), (true, &mut server.headers)] {
        for (key, value) in map.iter_mut() {
            if value == MASK {
                *value = find(key, header).ok_or_else(|| format!("Enter {key} again"))?;
            }
        }
    }
    Ok(())
}

/// What one change did: the agents it could not be made for, and why.
#[derive(Default)]
struct Outcome {
    failed: Vec<Value>,
    done: usize,
}

impl Outcome {
    fn fail(&mut self, agent: &str, error: String) {
        self.failed.push(json!({"agent": agent, "error": error}));
    }
}

/// Puts `server` as `name` into each of `agents`' files, taking `previous`
/// (a renamed one) away there, and takes it away from those of `drop`.
/// Where magpie has it, it is left be.
#[allow(clippy::too_many_arguments)]
fn put(
    seen: &Seen,
    aside: &Path,
    name: &str,
    previous: Option<&str>,
    server: &Server,
    agents: &[&str],
    drop: &[&str],
    outcome: &mut Outcome,
) {
    let old = previous.unwrap_or(name);
    for (file, servers) in seen.files.iter().zip(&seen.servers) {
        let wanted = agents.contains(&file.agent);
        if !wanted && !drop.contains(&file.agent) {
            continue;
        }
        if seen.magpies(file, old) || seen.magpies(file, name) {
            if wanted {
                outcome.fail(
                    file.agent,
                    format!(
                        "{name} in {} is kept by magpie: change it there",
                        label(file.agent)
                    ),
                );
            }
            continue;
        }
        let mut changes = Vec::new();
        // Renamed, or no more for this agent.
        if servers.contains_key(old) && (old != name || !wanted) {
            changes.push(Change::Take(old));
        }
        if wanted {
            match entry(file.agent, server) {
                Ok(fields) => changes.push(Change::Put(name, fields)),
                Err(why) => {
                    outcome.fail(file.agent, why);
                    continue;
                }
            }
        }
        if changes.is_empty() {
            continue;
        }
        match change(file, &changes, aside) {
            Ok(()) => outcome.done += 1,
            Err(e) => outcome.fail(file.agent, e),
        }
    }
}

fn backup(home: &Path) -> PathBuf {
    home.join("mcp-backup")
        .join(chrono::Local::now().format("%Y-%m-%d-%H%M%S").to_string())
}

fn agents_in(request: &Value, key: &str) -> Vec<&'static str> {
    let named = strings(&request[key]);
    AGENTS
        .into_iter()
        .filter(|a| named.iter().any(|n| n == a))
        .collect()
}

/// `mcp/…` requests: `list`; `save` (`name`, `server`, `agents` to have
/// it, `drop` to have it no more, `previous` when renamed); `share` (`name`, `from`: the agent whose
/// is given to the rest); `remove` (`names`, `agents`, all when left out).
pub fn handle_in(
    user: &Path,
    home: &Path,
    providers: &Value,
    request: &Value,
) -> Result<Value, String> {
    let kind = request["type"].as_str().unwrap_or_default();
    let aside = backup(home);
    let mut outcome = Outcome::default();
    match kind {
        "mcp/list" => {}
        "mcp/save" => {
            let name = request["name"].as_str().unwrap_or_default().trim();
            if !usable(name) {
                return Err("A name is letters, digits, - and _".into());
            }
            let previous = request["previous"]
                .as_str()
                .filter(|p| !p.is_empty() && *p != name);
            let seen = Seen::read(user, providers)?;
            if previous.is_some() && seen.names().iter().any(|n| n == name) {
                return Err(format!("There is a server named {name} already"));
            }
            let mut server: Server = serde_json::from_value(request["server"].clone())
                .map_err(|e| format!("Not a server: {e}"))?;
            server = checked(&server)?;
            unmasked(&seen, previous.unwrap_or(name), &mut server)?;
            let agents = agents_in(request, "agents");
            let drop = agents_in(request, "drop");
            if agents.is_empty() {
                return Err("Choose an agent to have it".into());
            }
            put(
                &seen,
                &aside,
                name,
                previous,
                &server,
                &agents,
                &drop,
                &mut outcome,
            );
        }
        "mcp/share" => {
            let name = request["name"].as_str().unwrap_or_default();
            let seen = Seen::read(user, providers)?;
            let from = request["from"].as_str().unwrap_or_default();
            let (server, _) = seen
                .of(from, name)
                .or_else(|| seen.main(name).map(|(s, _)| (s, true)))
                .ok_or_else(|| format!("No agent has {name}"))?;
            let agents: Vec<&str> = AGENTS
                .into_iter()
                .filter(|a| seen.of(a, name).is_some() || present(user, providers, a, &seen.files))
                .filter(|a| unsupported(a, &server).is_none())
                .collect();
            // Those it is magpie's in keep theirs: the rest are given it.
            let mine: Vec<&str> = agents
                .into_iter()
                .filter(|a| {
                    !seen
                        .files
                        .iter()
                        .any(|f| f.agent == *a && seen.magpies(f, name))
                })
                .collect();
            put(&seen, &aside, name, None, &server, &mine, &[], &mut outcome);
        }
        "mcp/remove" => {
            let seen = Seen::read(user, providers)?;
            let only = agents_in(request, "agents");
            let names = strings(&request["names"]);
            for (file, servers) in seen.files.iter().zip(&seen.servers) {
                if !only.is_empty() && !only.contains(&file.agent) {
                    continue;
                }
                let mut takes: Vec<Change<'_>> = Vec::new();
                for name in &names {
                    if !servers.contains_key(name) {
                        continue;
                    }
                    if seen.magpies(file, name) {
                        outcome.fail(
                            file.agent,
                            format!(
                                "{name} in {} is kept by magpie: change it there",
                                label(file.agent)
                            ),
                        );
                        continue;
                    }
                    takes.push(Change::Take(name));
                }
                if !takes.is_empty() {
                    match change(file, &takes, &aside) {
                        Ok(()) => outcome.done += takes.len(),
                        Err(e) => outcome.fail(file.agent, e),
                    }
                }
            }
        }
        _ => return Err(format!("Unknown request {kind}")),
    }
    if kind != "mcp/list" && outcome.done == 0 && !outcome.failed.is_empty() {
        let errors: Vec<&str> = outcome
            .failed
            .iter()
            .filter_map(|f| f["error"].as_str())
            .collect();
        return Err(errors.join("; "));
    }
    let mut payload = listed(user, providers)?;
    payload["failed"] = Value::Array(outcome.failed);
    payload["requestId"] = request["requestId"].clone();
    Ok(envelope(&format!("{kind}/response"), payload))
}

pub fn handle(home: &Path, request: &Value) -> Result<Value, String> {
    let config = crate::config::read(home).map_err(|e| e.to_string())?;
    handle_in(&user_home(), home, &config["providers"], request)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(user: &Path, home: &Path, request: Value) -> Result<Value, String> {
        handle_in(user, home, &json!({}), &request).map(|reply| reply["message"]["payload"].clone())
    }

    fn named<'a>(list: &'a Value, name: &str) -> &'a Value {
        list["servers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == name)
            .unwrap()
    }

    fn stdio(command: &str, env: &[(&str, &str)]) -> Server {
        Server {
            transport: "stdio".into(),
            command: command.into(),
            args: vec!["-y".into(), "pkg".into()],
            env: env
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            ..Server::default()
        }
    }

    #[test]
    fn each_agents_words_read_as_one_server() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let (user, home) = (user.path(), home.path());
        fs::write(
            user.join(".claude.json"),
            r#"{"numStartups":3,"mcpServers":{"linear":{"type":"http","url":"https://mcp.linear.app/mcp","headers":{"Authorization":"Bearer ${LINEAR_TOKEN}"}}}}"#,
        )
        .unwrap();
        fs::create_dir_all(user.join(".codex")).unwrap();
        fs::write(
            user.join(".codex/config.toml"),
            "model = \"gpt-5\"\n\n[mcp_servers.linear]\nurl = \"https://mcp.linear.app/mcp\"\nbearer_token_env_var = \"LINEAR_TOKEN\"\n",
        )
        .unwrap();
        fs::create_dir_all(user.join(".gemini")).unwrap();
        fs::write(
            user.join(".gemini/settings.json"),
            r#"{"mcpServers":{"linear":{"httpUrl":"https://mcp.linear.app/mcp","headers":{"Authorization":"Bearer abc"}}}}"#,
        )
        .unwrap();
        let list = ask(user, home, json!({"type":"mcp/list"})).unwrap();
        let linear = named(&list, "linear");
        assert_eq!(linear["server"]["transport"], "http");
        assert_eq!(
            linear["server"]["headers"]["Authorization"],
            "Bearer ${LINEAR_TOKEN}"
        );
        assert_eq!(linear["agents"]["claude"]["same"], true);
        assert_eq!(linear["agents"]["codex"]["same"], true, "{linear}");
        assert_eq!(linear["agents"]["gemini"]["same"], false);
        assert_eq!(
            linear["agents"]["gemini"]["server"]["headers"]["Authorization"], MASK,
            "a secret masked"
        );
        assert_eq!(linear["agents"]["grok"]["has"], false);
        assert!(
            linear["agents"]["antigravity"]["why"].is_string(),
            "Antigravity reads no ${{NAME}}"
        );
    }

    #[test]
    fn a_server_saved_is_written_in_each_agents_words_and_the_rest_kept() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let (user, home) = (user.path(), home.path());
        fs::write(
            user.join(".claude.json"),
            r#"{"numStartups":3,"mcpServers":{"x":{"command":"x","oauth":{"id":1}}},"tips":true}"#,
        )
        .unwrap();
        fs::create_dir_all(user.join(".codex")).unwrap();
        fs::write(
            user.join(".codex/config.toml"),
            "# mine\nmodel = \"gpt-5\"\n",
        )
        .unwrap();
        let server = stdio(
            "npx",
            &[("GITHUB_TOKEN", "${GITHUB_TOKEN}"), ("MODE", "fast")],
        );
        ask(
            user,
            home,
            json!({"type":"mcp/save","name":"github","server":server,"agents":["claude","codex","grok"]}),
        )
        .unwrap();
        let claude: Value =
            serde_json::from_slice(&fs::read(user.join(".claude.json")).unwrap()).unwrap();
        let keys: Vec<&String> = claude.as_object().unwrap().keys().collect();
        assert_eq!(
            keys,
            ["numStartups", "mcpServers", "tips"],
            "its order kept"
        );
        assert_eq!(
            claude["mcpServers"]["github"]["env"]["GITHUB_TOKEN"],
            "${GITHUB_TOKEN}"
        );
        assert_eq!(claude["mcpServers"]["x"]["oauth"]["id"], 1);
        let codex = fs::read_to_string(user.join(".codex/config.toml")).unwrap();
        assert!(codex.starts_with("# mine\nmodel = \"gpt-5\"\n"), "{codex}");
        assert!(codex.contains("env_vars = [\"GITHUB_TOKEN\"]"), "{codex}");
        assert!(codex.contains("MODE = \"fast\""), "{codex}");
        assert!(user.join(".grok/config.toml").is_file());
        let list = ask(user, home, json!({"type":"mcp/list"})).unwrap();
        let github = named(&list, "github");
        for agent in ["claude", "codex", "grok"] {
            assert_eq!(github["agents"][agent]["same"], true, "{agent}: {github}");
        }
        assert!(home.join("mcp-backup").is_dir(), "copied aside first");

        // Taken from Grok when asked, and from no agent left out unasked.
        let request = json!({"type":"mcp/save","name":"github","server":server,"agents":["claude"],"drop":["grok"]});
        ask(user, home, request).unwrap();
        let list = ask(user, home, json!({"type":"mcp/list"})).unwrap();
        let github = named(&list, "github");
        assert_eq!(github["agents"]["grok"]["has"], false);
        assert_eq!(github["agents"]["codex"]["has"], true);

        // Renamed; a masked secret kept as it was.
        let mut secret = stdio("npx", &[("API_KEY", "sk-123")]);
        ask(
            user,
            home,
            json!({"type":"mcp/save","name":"gh","server":secret,"agents":["claude"]}),
        )
        .unwrap();
        secret.env.insert("API_KEY".into(), MASK.into());
        ask(
            user,
            home,
            json!({"type":"mcp/save","name":"gh2","previous":"gh","server":secret,"agents":["claude"]}),
        )
        .unwrap();
        let claude: Value =
            serde_json::from_slice(&fs::read(user.join(".claude.json")).unwrap()).unwrap();
        assert_eq!(claude["mcpServers"]["gh2"]["env"]["API_KEY"], "sk-123");
        assert!(claude["mcpServers"].get("gh").is_none());
        let list = ask(user, home, json!({"type":"mcp/list"})).unwrap();
        assert_eq!(named(&list, "gh2")["server"]["env"]["API_KEY"], MASK);
    }

    #[test]
    fn shared_to_every_agent_but_where_it_cannot_be_or_magpie_has_it() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let (user, home) = (user.path(), home.path());
        for dir in [
            ".claude",
            ".codex",
            ".grok",
            ".config/magpie",
            ".aries/providers/antigravity/default/config",
        ] {
            fs::create_dir_all(user.join(dir)).unwrap();
        }
        fs::write(
            user.join(".config/magpie/library.json"),
            r#"{"applied":{"claude":{"mcp":["magpie-artifacts"]}}}"#,
        )
        .unwrap();
        fs::write(
            user.join(".claude.json"),
            r#"{"mcpServers":{"magpie-artifacts":{"command":"magpie"},"events":{"type":"sse","url":"https://e.example/sse"}}}"#,
        )
        .unwrap();
        ask(
            user,
            home,
            json!({"type":"mcp/share","name":"events","from":"claude"}),
        )
        .unwrap();
        assert!(
            !user.join(".codex/config.toml").exists(),
            "Codex has no SSE"
        );
        let list = ask(user, home, json!({"type":"mcp/list"})).unwrap();
        let events = named(&list, "events");
        assert_eq!(events["agents"]["antigravity"]["has"], true);
        assert_eq!(events["agents"]["grok"]["has"], false);

        assert_eq!(named(&list, "magpie-artifacts")["magpie"], true);
        assert!(
            ask(
                user,
                home,
                json!({"type":"mcp/remove","names":["magpie-artifacts"]})
            )
            .is_err()
        );
        assert!(
            ask(user, home, json!({"type":"mcp/save","name":"magpie-artifacts","server":stdio("x", &[]),"agents":["claude"]}))
                .is_err()
        );
        ask(user, home, json!({"type":"mcp/remove","names":["events"]})).unwrap();
        let list = ask(user, home, json!({"type":"mcp/list"})).unwrap();
        assert!(
            list["servers"]
                .as_array()
                .unwrap()
                .iter()
                .all(|s| s["name"] != "events")
        );
        let claude = fs::read_to_string(user.join(".claude.json")).unwrap();
        assert!(claude.contains("magpie-artifacts"));
    }

    #[test]
    fn what_an_agent_cannot_have_is_said() {
        let sse = Server {
            transport: "sse".into(),
            url: "https://x".into(),
            ..Server::default()
        };
        assert!(unsupported("codex", &sse).is_some());
        assert!(unsupported("grok", &sse).is_some());
        assert!(unsupported("gemini", &sse).is_none());
        let renamed = stdio("x", &[("TOKEN", "${OTHER}")]);
        assert!(unsupported("codex", &renamed).is_some());
        assert!(unsupported("claude", &renamed).is_none());
        assert!(unsupported("antigravity", &renamed).is_some());
    }
}
