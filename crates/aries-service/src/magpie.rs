//! What magpie (usemagpie.ai) keeps in the agents' own files, for Aries to
//! leave to it.
//!
//! magpie's Library writes MCP servers and skills into each agent's files
//! and records what it wrote in `library.json`'s `applied` (by its own id of
//! the agent), so that it only ever takes away its own: one Aries changed or
//! removed would be put back at magpie's next sync. Its skills are folders
//! under its config folder, linked into the agents'. Aries shows these as
//! magpie's and changes none of them.

use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

/// magpie's config folder: `$XDG_CONFIG_HOME/magpie`, else `~/.config/magpie`.
fn dir(user: &Path) -> PathBuf {
    match std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from) {
        Some(config) if config.is_absolute() && config.starts_with(user) => config.join("magpie"),
        _ => user.join(".config").join("magpie"),
    }
}

/// Aries's name for an agent magpie names its own way; `None` for one
/// Aries has no place for (Cursor, Zed …).
fn ours(agent: &str) -> Option<&'static str> {
    Some(match agent {
        "claude" => "claude",
        "codex" => "codex",
        "gemini" => "gemini",
        // The Antigravity CLI (`agy`), whose files are ~/.gemini/config's.
        "agy" => "antigravity",
        "grok" => "grok",
        _ => return None,
    })
}

/// What magpie wrote into the agents, by Aries's id of each.
#[derive(Default)]
pub struct Magpie {
    /// Its folder, as written and as it really is (a link into it followed).
    roots: Vec<PathBuf>,
    mcp: HashMap<&'static str, HashSet<String>>,
    skills: HashMap<&'static str, HashSet<String>>,
}

impl Magpie {
    /// magpie's record on this computer, or nothing when it isn't here.
    pub fn here(user: &Path) -> Self {
        let root = dir(user);
        let Ok(text) = fs::read(root.join("library.json")) else {
            return Self::default();
        };
        let library: Value = serde_json::from_slice(&text).unwrap_or_default();
        let real = root.canonicalize().unwrap_or_else(|_| root.clone());
        let mut found = Self {
            roots: vec![root, real],
            ..Self::default()
        };
        let names = |list: &Value| -> HashSet<String> {
            list.as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        };
        for (agent, applied) in library["applied"].as_object().into_iter().flatten() {
            let Some(id) = ours(agent) else { continue };
            found
                .mcp
                .entry(id)
                .or_default()
                .extend(names(&applied["mcp"]));
            found
                .skills
                .entry(id)
                .or_default()
                .extend(names(&applied["skills"]));
        }
        found
    }

    /// Whether the MCP server `name` in `agent`'s file is magpie's.
    pub fn has_server(&self, agent: &str, name: &str) -> bool {
        self.mcp
            .get(agent)
            .is_some_and(|names| names.contains(name))
    }

    /// Whether a skill is magpie's: one it wrote into the agent at `place`,
    /// or a link into its own folder.
    pub fn has_skill(&self, place: &str, name: &str, real: &Path) -> bool {
        self.skills
            .get(place)
            .is_some_and(|names| names.contains(name))
            || self.roots.iter().any(|root| real.starts_with(root))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_magpie_wrote_is_told_by_its_record_and_its_folder() {
        let user = tempfile::tempdir().unwrap();
        let user = user.path();
        assert!(!Magpie::here(user).has_server("claude", "magpie-artifacts"));
        let root = user.join(".config/magpie");
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("library.json"),
            r#"{"applied":{"claude":{"mcp":["magpie-artifacts"],"skills":["pdf"]},"agy":{"mcp":["linear"]},"cursor":{"mcp":["x"]}}}"#,
        )
        .unwrap();
        let magpie = Magpie::here(user);
        assert!(magpie.has_server("claude", "magpie-artifacts"));
        assert!(magpie.has_server("antigravity", "linear"));
        assert!(!magpie.has_server("codex", "magpie-artifacts"));
        assert!(magpie.has_skill("claude", "pdf", Path::new("/elsewhere/pdf")));
        assert!(magpie.has_skill("codex", "draw", &root.join("library/skills/draw")));
        assert!(!magpie.has_skill("codex", "draw", &user.join(".codex/skills/draw")));
    }
}
