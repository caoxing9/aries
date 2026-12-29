//! The variables each agent was given in its own settings, before Aries
//! gave them to every agent: Claude Code's `settings.json` `env`, Codex's
//! `config.toml` `[shell_environment_policy] set`, the Gemini CLI's
//! `.env`. Settings › Environment offers to bring them over (`vars.rs`),
//! so one set by hand for Claude reaches Codex and Gemini too.
//!
//! Read from each account's own folder (an account added in the Agents
//! settings may name another), once for a folder two accounts share.
//! Values stay here: a client is told names, never values.

use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
};

/// The agents' variables found in one settings file.
pub struct Found {
    /// The provider it was found for (`claude`, or an account's name).
    pub id: String,
    pub label: String,
    pub path: PathBuf,
    /// By name, in the file's order.
    pub vars: Vec<(String, String)>,
}

const FAMILIES: [&str; 3] = ["claude", "codex", "gemini"];

fn family_label(family: &str) -> &'static str {
    match family {
        "codex" => "Codex",
        "gemini" => "Gemini",
        _ => "Claude",
    }
}

/// Every provider of `family` in `config`: the family's own and the
/// accounts that extend it, switched off or not (what is in their files
/// is the user's either way).
fn providers<'a>(config: &'a Value, family: &'a str) -> Vec<(String, Value)> {
    let listed = config["providers"].as_object();
    let own = listed
        .and_then(|all| all.get(family))
        .cloned()
        .unwrap_or(Value::Null);
    let mut found = vec![(family.to_owned(), own)];
    for (name, settings) in listed.into_iter().flatten() {
        if name != family && settings["extends"] == family {
            found.push((name.clone(), settings.clone()));
        }
    }
    found
}

/// The file where a provider of `family` keeps its variables.
fn file_of(family: &str, settings: &Value) -> Option<PathBuf> {
    Some(match family {
        "codex" => crate::models::kept(settings, "CODEX_HOME", ".codex").join("config.toml"),
        "gemini" => crate::provider::ops::transcript::gemini_env_file(settings)?,
        _ => crate::models::kept(settings, "CLAUDE_CONFIG_DIR", ".claude").join("settings.json"),
    })
}

/// A JSON or TOML scalar as the text an environment variable holds.
fn text_of_json(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

fn claude_vars(text: &str) -> Vec<(String, String)> {
    let Ok(settings) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    settings["env"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(name, value)| Some((name.clone(), text_of_json(value)?)))
        .collect()
}

fn codex_vars(text: &str) -> Vec<(String, String)> {
    let Ok(config) = text.parse::<toml::Table>() else {
        return Vec::new();
    };
    let Some(set) = config
        .get("shell_environment_policy")
        .and_then(|policy| policy.get("set"))
        .and_then(toml::Value::as_table)
    else {
        return Vec::new();
    };
    set.iter()
        .filter_map(|(name, value)| {
            let text = match value {
                toml::Value::String(text) => text.clone(),
                toml::Value::Integer(number) => number.to_string(),
                toml::Value::Float(number) => number.to_string(),
                toml::Value::Boolean(flag) => flag.to_string(),
                _ => return None,
            };
            Some((name.clone(), text))
        })
        .collect()
}

/// A `.env` file as the Gemini CLI reads it: `NAME=value` lines, maybe
/// after `export`, the value maybe quoted; `#` starts a comment, inside
/// an unquoted value only after a space.
fn dotenv_vars(text: &str) -> Vec<(String, String)> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            let line = line.strip_prefix("export ").unwrap_or(line).trim_start();
            if line.starts_with('#') {
                return None;
            }
            let (name, value) = line.split_once('=')?;
            let value = value.trim();
            let value = if let Some(quoted) = value.strip_prefix('"') {
                let end = quoted.rfind('"')?;
                quoted[..end].replace("\\n", "\n").replace("\\\"", "\"")
            } else if let Some(quoted) = value.strip_prefix('\'') {
                quoted[..quoted.rfind('\'')?].to_owned()
            } else {
                match value.find(" #") {
                    Some(at) => value[..at].trim_end().to_owned(),
                    None => value.to_owned(),
                }
            };
            Some((name.trim().to_owned(), value))
        })
        .collect()
}

fn vars_in(family: &str, text: &str) -> Vec<(String, String)> {
    match family {
        "codex" => codex_vars(text),
        "gemini" => dotenv_vars(text),
        _ => claude_vars(text),
    }
}

/// What every agent's settings give, those with nothing left out.
pub fn found(config: &Value) -> Vec<Found> {
    let mut all: Vec<Found> = Vec::new();
    let mut seen: Vec<PathBuf> = Vec::new();
    for family in FAMILIES {
        for (id, settings) in providers(config, family) {
            let Some(path) = file_of(family, &settings) else {
                continue;
            };
            let real = path.canonicalize().unwrap_or_else(|_| path.clone());
            if seen.contains(&real) {
                continue;
            }
            seen.push(real);
            let Ok(text) = fs::read_to_string(&path) else {
                continue;
            };
            let vars: Vec<_> = vars_in(family, &text)
                .into_iter()
                .filter(|(name, value)| !name.is_empty() && !value.is_empty())
                .collect();
            if vars.is_empty() {
                continue;
            }
            let label = settings["label"]
                .as_str()
                .filter(|label| !label.is_empty())
                .map(|label| format!("{} · {label}", family_label(family)))
                .unwrap_or_else(|| family_label(family).to_owned());
            all.push(Found {
                id,
                label,
                path,
                vars,
            });
        }
    }
    all
}

/// Whether a variable looks like a secret, by its name or by a password
/// in an address: what the import ticks as one, for the user to change.
pub fn looks_secret(name: &str, value: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    let named = [
        "KEY",
        "TOKEN",
        "SECRET",
        "PASS",
        "CREDENTIAL",
        "AUTH",
        "PRIVATE",
    ]
    .iter()
    .any(|word| upper.contains(word));
    let userinfo = value
        .split_once("://")
        .map(|(_, rest)| rest.split(['/', '?', '#']).next().unwrap_or_default())
        .and_then(|authority| authority.rsplit_once('@'))
        .is_some_and(|(info, _)| info.contains(':'));
    named || userinfo
}

/// `path` with the home folder as `~`, as a client shows it.
pub fn shown_path(path: &Path) -> String {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    match home
        .as_deref()
        .and_then(|home| path.strip_prefix(home).ok())
    {
        Some(rest) => format!("~/{}", rest.display()),
        None => path.display().to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn each_agent_s_file_is_read_as_it_reads_it() {
        assert_eq!(
            claude_vars(r#"{"env":{"A":"1","B":2,"C":true,"D":{}},"model":"x"}"#),
            [("A", "1"), ("B", "2"), ("C", "true")].map(|(n, v)| (n.into(), v.into()))
        );
        assert_eq!(
            codex_vars("model = \"x\"\n[shell_environment_policy]\nset = { A = \"1\", B = 2 }\n"),
            [("A", "1"), ("B", "2")].map(|(n, v)| (n.into(), v.into()))
        );
        assert_eq!(
            codex_vars("[shell_environment_policy.set]\nTOKEN = \"t\"\n"),
            [("TOKEN".into(), "t".into())]
        );
        assert_eq!(
            dotenv_vars(
                "# comment\nexport A=1\nB=\"two words\"\nC='x#y'\nD=plain # note\nE=a#b\nnot a line\n"
            ),
            [
                ("A", "1"),
                ("B", "two words"),
                ("C", "x#y"),
                ("D", "plain"),
                ("E", "a#b")
            ]
            .map(|(n, v)| (n.into(), v.into()))
        );
        assert!(claude_vars("not json").is_empty());
        assert!(codex_vars("not = = toml").is_empty());
    }

    #[test]
    fn a_secret_is_guessed_from_its_name_or_a_password_in_an_address() {
        for (name, value) in [
            ("SIGNOZ_API_KEY", "x"),
            ("GITHUB_TOKEN", "x"),
            ("BULLBOARD_PASS", "x"),
            ("PG_URL", "postgres://user:pw@host:5432/db"),
        ] {
            assert!(looks_secret(name, value), "{name}");
        }
        for (name, value) in [
            ("SIGNOZ_URL", "https://signoz.example.com"),
            ("BULLBOARD_USER", "admin"),
            ("MAIL", "mailto:someone@example.com"),
            ("PG_URL", "postgres://user@host/db"),
        ] {
            assert!(!looks_secret(name, value), "{name}");
        }
    }

    #[test]
    fn each_account_s_folder_is_read_and_one_shared_once() {
        let dir = tempfile::tempdir().unwrap();
        let (claude, work, codex) = (
            dir.path().join("claude"),
            dir.path().join("work"),
            dir.path().join("codex"),
        );
        for folder in [&claude, &work, &codex] {
            fs::create_dir_all(folder).unwrap();
        }
        fs::write(claude.join("settings.json"), r#"{"env":{"A":"1"}}"#).unwrap();
        fs::write(work.join("settings.json"), r#"{"env":{"B":"2"}}"#).unwrap();
        fs::write(
            codex.join("config.toml"),
            "[shell_environment_policy]\nset = {}\n",
        )
        .unwrap();
        let config = json!({"providers":{
            "claude":{"env":{"CLAUDE_CONFIG_DIR":claude}},
            "work":{"extends":"claude","label":"Work","env":{"CLAUDE_CONFIG_DIR":work}},
            "same":{"extends":"claude","env":{"CLAUDE_CONFIG_DIR":claude}},
            "codex":{"env":{"CODEX_HOME":codex}},
            "gemini":{"env":{"GEMINI_CLI_HOME":dir.path().join("none")}},
        }});
        let all = found(&config);
        let seen: Vec<_> = all
            .iter()
            .map(|f| (f.id.as_str(), f.label.as_str(), f.vars.len()))
            .collect();
        assert_eq!(
            seen,
            [("claude", "Claude", 1), ("work", "Claude · Work", 1)]
        );
    }
}
