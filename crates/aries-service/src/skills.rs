//! Skills every agent has, whatever its provider.
//!
//! A skill is a folder with a `SKILL.md`, as each of the agents keeps
//! them, each in its own place: Claude in `~/.claude/skills`, Codex in
//! `~/.codex/skills`, and so on. One kept in `~/.agents/skills`, the place
//! the agents share by convention, is global: Codex, the Gemini CLI, Grok and
//! Antigravity read it as it is, and Aries links each one there into
//! Claude's place (which Grok reads too), and Antigravity's for one before
//! it read the global place (it takes one of a name), where nothing of its
//! name is, so they have it inside and outside Aries alike.
//!
//! Shared from where it is, a skill moves to `~/.agents/skills`, a link left
//! behind where its agents need one; its other copies, of another version or in the way of a
//! link, are moved aside to `<home>/skills-backup`, never deleted; so is
//! one removed. More come from a folder of this Mac or from git.
//!
//! A skill can be kept from some agents: their links taken out (and its
//! folder moved out of the global place when an agent that reads that place
//! is one of them), what is turned off remembered in `skills.json` so the
//! links are not made again.

use crate::host::envelope;
use serde_json::{Value, json};
use std::{
    collections::hash_map::DefaultHasher,
    fs,
    hash::{Hash, Hasher},
    io,
    path::{Path, PathBuf},
};

/// Where the agents share skills by convention.
const GLOBAL: &str = ".agents/skills";

/// The agents, by provider family.
pub(crate) const AGENTS: [&str; 5] = ["claude", "codex", "gemini", "antigravity", "grok"];

/// A place an agent keeps skills, under the user's home folder.
pub(crate) struct Place {
    pub(crate) id: &'static str,
    pub(crate) dir: &'static str,
    /// The agents that read it.
    pub(crate) read_by: &'static [&'static str],
    /// Whether global skills are linked into it (its agents do not read
    /// the global place, or did not once), when the folder holding it is there.
    pub(crate) linked: bool,
}

pub(crate) const PLACES: [Place; 7] = [
    Place {
        id: "agents",
        dir: GLOBAL,
        read_by: &["codex", "gemini", "grok", "antigravity"],
        linked: false,
    },
    Place {
        id: "claude",
        dir: ".claude/skills",
        read_by: &["claude", "grok"],
        linked: true,
    },
    Place {
        id: "codex",
        dir: ".codex/skills",
        read_by: &["codex"],
        linked: false,
    },
    Place {
        id: "gemini",
        dir: ".gemini/skills",
        read_by: &["gemini", "antigravity"],
        linked: false,
    },
    Place {
        id: "antigravity",
        dir: ".gemini/config/skills",
        read_by: &["antigravity"],
        linked: true,
    },
    Place {
        id: "antigravity-cli",
        dir: ".gemini/antigravity-cli/skills",
        read_by: &["antigravity"],
        linked: false,
    },
    Place {
        id: "grok",
        dir: ".grok/skills",
        read_by: &["grok"],
        linked: false,
    },
];

/// One copy of a skill: in which place, at what path.
pub(crate) struct Copy {
    place: &'static Place,
    pub(crate) name: String,
    path: PathBuf,
    /// Where it really is (a link followed).
    real: PathBuf,
    link: bool,
}

fn user_home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default()
}

/// The skills in `place`: folders (or links to them) with a `SKILL.md`.
fn copies_in(user: &Path, place: &'static Place) -> Vec<Copy> {
    let mut found: Vec<Copy> = fs::read_dir(user.join(place.dir))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            if name.starts_with('.') || !path.join("SKILL.md").is_file() {
                return None;
            }
            Some(Copy {
                place,
                real: path.canonicalize().ok()?,
                link: path
                    .symlink_metadata()
                    .is_ok_and(|m| m.file_type().is_symlink()),
                name,
                path,
            })
        })
        .collect();
    found.sort_by(|a, b| a.name.cmp(&b.name));
    found
}

pub(crate) fn all_copies(user: &Path) -> Vec<Copy> {
    PLACES
        .iter()
        .flat_map(|place| copies_in(user, place))
        .collect()
}

/// What a `SKILL.md` says it is for (its front matter's `description`).
pub(crate) fn description(skill: &Path) -> String {
    front(skill, "description")
}

fn front_in_text(text: &str, key: &str) -> String {
    let mut lines = text.lines();
    if lines.next().map(str::trim) != Some("---") {
        return String::new();
    }
    let mut lines = lines.take_while(|line| line.trim() != "---").peekable();
    while let Some(line) = lines.next() {
        let Some(value) = line
            .strip_prefix(key)
            .and_then(|rest| rest.strip_prefix(':'))
        else {
            continue;
        };
        let value = value.trim();
        if matches!(value, ">" | "|" | ">-" | "|-" | "") {
            let mut parts = Vec::new();
            while let Some(next) = lines.peek() {
                if !next.starts_with(' ') && !next.starts_with('\t') {
                    break;
                }
                parts.push(next.trim().to_owned());
                lines.next();
            }
            return parts.join(" ");
        }
        return value.trim_matches(|c| c == '"' || c == '\'').to_owned();
    }
    String::new()
}

/// A field of a `SKILL.md`'s front matter, folded lines (`>`) joined.
pub(crate) fn front(skill: &Path, key: &str) -> String {
    let text = fs::read_to_string(skill.join("SKILL.md")).unwrap_or_default();
    front_in_text(&text, key)
}

struct ParsedSkill {
    has_front: bool,
    name: String,
    description: String,
    updated: Option<u64>,
}

impl ParsedSkill {
    fn read(dir: &Path) -> Self {
        let path = dir.join("SKILL.md");
        let text = fs::read_to_string(&path).unwrap_or_default();
        let has_front = text.lines().next().map(str::trim) == Some("---");
        let (name, description) = if has_front {
            (front_in_text(&text, "name"), front_in_text(&text, "description"))
        } else {
            (String::new(), String::new())
        };
        let updated = fs::metadata(&path)
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
            .and_then(|d| u64::try_from(d.as_millis()).ok());
        Self {
            has_front,
            name,
            description,
            updated,
        }
    }

    fn problems(&self, expected_name: &str) -> Vec<&'static str> {
        let mut wrong = Vec::new();
        if !self.has_front {
            wrong.push("no-front-matter");
            return wrong;
        }
        if self.description.is_empty() {
            wrong.push("no-description");
        }
        if !self.name.is_empty() && self.name != expected_name {
            wrong.push("name-differs");
        }
        wrong
    }
}

/// What a skill's files hold, to tell two copies apart: `None` past what is
/// worth reading (taken as different).
fn fingerprint(dir: &Path) -> Option<u64> {
    const MOST: u64 = 20 * 1024 * 1024;
    fn walk(at: &Path, files: &mut Vec<PathBuf>) -> io::Result<()> {
        for entry in fs::read_dir(at)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            let name = entry.file_name();
            if name == ".DS_Store" || name == ".git" {
                continue;
            }
            if kind.is_dir() {
                walk(&entry.path(), files)?;
            } else {
                files.push(entry.path());
            }
        }
        Ok(())
    }
    let mut files = Vec::new();
    walk(dir, &mut files).ok()?;
    files.sort();
    let mut hasher = DefaultHasher::new();
    let mut read = 0;
    for file in files {
        read += file.symlink_metadata().ok()?.len();
        if read > MOST {
            return None;
        }
        file.strip_prefix(dir).ok()?.hash(&mut hasher);
        match fs::read_link(&file) {
            Ok(target) => target.hash(&mut hasher),
            Err(_) => fs::read(&file).ok()?.hash(&mut hasher),
        }
    }
    Some(hasher.finish())
}

/// Where an agent takes a skill of a name from, the first found winning;
/// `true` when it takes every one it finds (Codex: two of a name, both).
/// As the agents were found to do: Grok's own place, then the global one,
/// then Claude's; Antigravity's CLI place, then `~/.gemini/skills`, then
/// its config's, then the global one; the Gemini CLI the global place over
/// its own.
fn precedence(agent: &str) -> (&'static [&'static str], bool) {
    match agent {
        "claude" => (&["claude"], false),
        "codex" => (&["agents", "codex"], true),
        "gemini" => (&["agents", "gemini"], false),
        "grok" => (&["grok", "agents", "claude"], false),
        "antigravity" => (
            &["antigravity-cli", "gemini", "antigravity", "agents"],
            false,
        ),
        _ => (&[], false),
    }
}

/// Links in the agents' places to what is not there any more.
fn broken_links(user: &Path) -> Vec<PathBuf> {
    let mut broken = Vec::new();
    for place in &PLACES {
        for entry in fs::read_dir(user.join(place.dir))
            .into_iter()
            .flatten()
            .flatten()
        {
            let path = entry.path();
            let link = path
                .symlink_metadata()
                .is_ok_and(|m| m.file_type().is_symlink());
            if link && !path.exists() {
                broken.push(path);
            }
        }
    }
    broken
}

/// The skills found, by name: where each copy is, whether it is global,
/// which agents have it, and how many versions of it there are.
pub(crate) fn listed(user: &Path) -> Value {
    let copies = all_copies(user);
    let magpie = crate::magpie::Magpie::here(user);
    let mut parsed_cache: std::collections::HashMap<PathBuf, ParsedSkill> =
        std::collections::HashMap::new();
    let mut by_name: std::collections::BTreeMap<&str, Vec<&Copy>> =
        std::collections::BTreeMap::new();
    for copy in &copies {
        by_name.entry(copy.name.as_str()).or_default().push(copy);
        parsed_cache
            .entry(copy.real.clone())
            .or_insert_with(|| ParsedSkill::read(&copy.real));
    }
    let skills: Vec<Value> = by_name
        .into_iter()
        .map(|(name, these)| {
            let global = these.iter().find(|c| c.place.id == "agents").copied();
            // Versions: copies at one real folder are one; else lazily compare by content
            // so single-real-path skills never read megabytes of assets to hash.
            let mut versions: Vec<(PathBuf, Option<Option<u64>>)> = Vec::new();
            let version_of =
                |copy: &Copy, versions: &mut Vec<(PathBuf, Option<Option<u64>>)>| {
                    if let Some(at) = versions.iter().position(|(real, _)| *real == copy.real) {
                        return at;
                    }
                    if versions.is_empty() {
                        versions.push((copy.real.clone(), None));
                        return 0;
                    }
                    let print = fingerprint(&copy.real);
                    for (at, (real, slot)) in versions.iter_mut().enumerate() {
                        let other = *slot.get_or_insert_with(|| fingerprint(real));
                        if print.is_some() && other == print {
                            return at;
                        }
                    }
                    versions.push((copy.real.clone(), Some(print)));
                    versions.len() - 1
                };
            // The global copy, if any, is version 0.
            if let Some(global) = global {
                version_of(global, &mut versions);
            }
            let listed_copies: Vec<Value> = these
                .iter()
                .map(|copy| {
                    let shown = copy.path.strip_prefix(user).map_or_else(
                        |_| copy.path.display().to_string(),
                        |rest| format!("~/{}", rest.display()),
                    );
                    let meta = &parsed_cache[&copy.real];
                    json!({
                        "place": copy.place.id,
                        "path": copy.path,
                        "shown": shown,
                        "description": meta.description,
                        "updated": meta.updated,
                        "link": copy.link,
                        "version": version_of(copy, &mut versions),
                        "magpie": magpie.has_skill(copy.place.id, &copy.name, &copy.real),
                        "problems": meta.problems(&copy.name),
                    })
                })
                .collect();
            let agents: serde_json::Map<String, Value> = AGENTS
                .iter()
                .map(|agent| {
                    let has = these.iter().any(|c| c.place.read_by.contains(agent));
                    ((*agent).to_owned(), json!(has))
                })
                .collect();
            // Which copy each agent that has it takes (by index in `copies`).
            let uses: serde_json::Map<String, Value> = AGENTS
                .iter()
                .filter_map(|agent| {
                    let (order, every) = precedence(agent);
                    let mut found: Vec<usize> = Vec::new();
                    for id in order {
                        found.extend(
                            these
                                .iter()
                                .enumerate()
                                .filter(|(_, c)| c.place.id == *id)
                                .map(|(at, _)| at),
                        );
                    }
                    if !every {
                        found.truncate(1);
                    }
                    (!found.is_empty()).then(|| ((*agent).to_owned(), json!(found)))
                })
                .collect();
            let about = global.unwrap_or(these[0]);
            let about_meta = &parsed_cache[&about.real];
            json!({
                "uses": uses,
                "name": name,
                "description": about_meta.description,
                "updated": about_meta.updated,
                "global": global.is_some(),
                "agents": agents,
                "magpie": listed_copies.iter().any(|c| c["magpie"] == true),
                "copies": listed_copies,
                "versions": versions.len(),
            })
        })
        .collect();
    let broken: Vec<Value> = broken_links(user)
        .into_iter()
        .map(|path| {
            let target = fs::read_link(&path).unwrap_or_default();
            json!({"path": path, "target": target})
        })
        .collect();
    json!({"skills": skills, "global": user.join(GLOBAL), "broken": broken})
}

/// Whether `link` is a link Aries made to a global skill that is gone.
#[cfg(unix)]
fn dangling_ours(link: &Path, global: &Path) -> bool {
    fs::read_link(link).is_ok_and(|target| target.starts_with(global) && !link.exists())
}

/// Links each global skill into `dir` where nothing of its name is, but
/// for those `kept_from` says are not for it, and takes away links there to
/// global skills that are gone.
#[cfg(unix)]
pub fn link_into(user: &Path, dir: &Path, kept_from: impl Fn(&str) -> bool) {
    let global = user.join(GLOBAL);
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        if dangling_ours(&entry.path(), &global) {
            let _ = fs::remove_file(entry.path());
        }
    }
    let Ok(global_real) = global.canonicalize() else {
        return;
    };
    if dir.canonicalize().is_ok_and(|real| real == global_real) {
        return;
    }
    for skill in copies_in(user, &PLACES[0]) {
        let link = dir.join(&skill.name);
        if kept_from(&skill.name) || link.symlink_metadata().is_ok() {
            continue;
        }
        if fs::create_dir_all(dir).is_ok() {
            let _ = std::os::unix::fs::symlink(global.join(&skill.name), &link);
        }
    }
}

#[cfg(not(unix))]
pub fn link_into(_user: &Path, _dir: &Path, _kept_from: impl Fn(&str) -> bool) {}

/// Links the global skills into the places of the agents that do not read
/// them where they are, for those of them on this Mac, but where a skill
/// is turned off; links Aries made elsewhere to ones gone are taken away.
pub fn sync(user: &Path, home: &Path) {
    let off = turned_off(home);
    let global = user.join(GLOBAL);
    for place in PLACES.iter().skip(1) {
        let dir = user.join(place.dir);
        if place.linked {
            // `~/.claude`, `~/.gemini/config`: the agent is there.
            if dir.parent().is_some_and(Path::is_dir) {
                link_into(user, &dir, |name| kept_from(&off, name, place.read_by));
            }
            continue;
        }
        #[cfg(unix)]
        for entry in fs::read_dir(&dir).into_iter().flatten().flatten() {
            if dangling_ours(&entry.path(), &global) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

/// The agents each skill is turned off for, by name.
fn turned_off(home: &Path) -> std::collections::BTreeMap<String, Vec<String>> {
    fs::read(home.join(IN_USE))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|kept| serde_json::from_value(kept["off"].clone()).ok())
        .unwrap_or_default()
}

/// Whether skill `name` is turned off for one of `agents`.
fn kept_from(
    off: &std::collections::BTreeMap<String, Vec<String>>,
    name: &str,
    agents: &[&str],
) -> bool {
    off.get(name)
        .is_some_and(|these| these.iter().any(|a| agents.contains(&a.as_str())))
}

/// Remembers the agents `name` is turned off for (none: forgotten).
fn keep_off(home: &Path, name: &str, agents: &[String]) -> Result<(), String> {
    let mut kept = fs::read(home.join(IN_USE))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({"linking": true}));
    if !kept["off"].is_object() {
        kept["off"] = json!({});
    }
    let off = kept["off"].as_object_mut().expect("an object");
    if agents.is_empty() {
        if off.remove(name).is_none() {
            return Ok(());
        }
    } else {
        off.insert(name.to_owned(), json!(agents));
    }
    let mut bytes = serde_json::to_vec_pretty(&kept).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    crate::state::write(home, IN_USE, &bytes).map_err(|e| e.to_string())
}

/// Written when skills are first looked at here: till then Aries leaves
/// the agents' folders as they are.
const IN_USE: &str = "skills.json";

/// Before an agent starts: the global skills linked where it reads them,
/// a Claude account kept in a folder of its own (`CLAUDE_CONFIG_DIR`) too.
pub fn for_session(home: &Path, family: &str, settings: &Value) {
    let user = user_home();
    if user.as_os_str().is_empty() || !home.join(IN_USE).is_file() {
        return;
    }
    sync(&user, home);
    if family == "claude" {
        let config = crate::models::kept(settings, "CLAUDE_CONFIG_DIR", ".claude");
        if config.is_dir() {
            let off = turned_off(home);
            link_into(&user, &config.join("skills"), |name| {
                kept_from(&off, name, &["claude"])
            });
        }
    }
}

/// Where what is moved aside goes: a folder for each time.
fn backup(home: &Path) -> PathBuf {
    home.join("skills-backup")
        .join(chrono::Local::now().format("%Y-%m-%d-%H%M%S").to_string())
}

/// A name a skill's folder may have: no path, nothing hidden.
pub(crate) fn usable_name(name: &str) -> bool {
    !name.is_empty() && !name.contains(['/', '\\']) && !name.starts_with('.') && name.len() <= 128
}

/// A name for a new skill, as the Agent Skills format has it: lower case
/// letters, digits and hyphens.
fn new_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('-')
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Moves `path` (a folder or a link) aside into `aside`, keeping where it was.
fn move_aside(path: &Path, aside: &Path, place: &str) -> Result<(), String> {
    let name = path.file_name().ok_or("No name")?;
    let to = aside.join(place).join(name);
    fs::create_dir_all(to.parent().expect("a parent")).map_err(|e| e.to_string())?;
    fs::rename(path, &to).map_err(|error| format!("Moving {} aside: {error}", path.display()))
}

/// A skill magpie keeps in an agent is left to it: changed here, magpie
/// would put it back as it was at its next sync.
fn leave_to_magpie(user: &Path, copies: &[Copy], name: &str) -> Result<(), String> {
    let magpie = crate::magpie::Magpie::here(user);
    if copies
        .iter()
        .any(|c| magpie.has_skill(c.place.id, &c.name, &c.real))
    {
        return Err(format!("{name} is kept by magpie: change it there"));
    }
    Ok(())
}

/// Makes the copy of `name` at `path` global (see the module's notes).
fn share(user: &Path, home: &Path, name: &str, path: &Path) -> Result<(), String> {
    let copies: Vec<Copy> = all_copies(user)
        .into_iter()
        .filter(|c| c.name == name)
        .collect();
    let chosen = copies
        .iter()
        .find(|c| c.path == path)
        .ok_or_else(|| format!("{name} is not at {}", path.display()))?;
    leave_to_magpie(user, &copies, name)?;
    let global_dir = user.join(GLOBAL);
    let target = global_dir.join(name);
    let aside = backup(home);
    if chosen.place.id != "agents" {
        fs::create_dir_all(&global_dir).map_err(|e| e.to_string())?;
        if target.symlink_metadata().is_ok() {
            move_aside(&target, &aside, "agents")?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            if chosen.link {
                // Kept by something else (a link to its folder): linked to
                // from the global place too, left where it is.
                symlink(&chosen.real, &target).map_err(|e| e.to_string())?;
            } else {
                fs::rename(&chosen.path, &target).map_err(|error| {
                    format!(
                        "Moving {} to {}: {error}",
                        chosen.path.display(),
                        target.display()
                    )
                })?;
                // A link back where its agents do not read the global
                // place; where they do, it would be the same skill twice.
                if chosen.place.linked {
                    symlink(&target, &chosen.path).map_err(|e| e.to_string())?;
                }
            }
        }
    }
    let real = target.canonicalize().map_err(|e| e.to_string())?;
    for copy in &copies {
        if copy.path == chosen.path || copy.place.id == "agents" {
            continue;
        }
        let same = copy.real == real
            || (copy.link && copy.path.canonicalize().is_ok_and(|now| now == real));
        if same {
            continue;
        }
        // A link to the folder just moved: made again to where it is now.
        if copy.link && copy.real == chosen.real {
            fs::remove_file(&copy.path).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            if copy.place.linked {
                std::os::unix::fs::symlink(&target, &copy.path).map_err(|e| e.to_string())?;
            }
            continue;
        }
        // Another version, or the same one again where its agent reads the
        // global place too: aside, and a link where one is wanted.
        move_aside(&copy.path, &aside, copy.place.id)?;
        #[cfg(unix)]
        if copy.place.linked {
            std::os::unix::fs::symlink(&target, &copy.path).map_err(|e| e.to_string())?;
        }
    }
    keep_off(home, name, &[])?;
    sync(user, home);
    Ok(())
}

/// The places an agent has a skill from, the one chosen first.
fn places_for(agent: &str) -> &'static [&'static str] {
    match agent {
        "codex" => &["agents", "codex"],
        "gemini" => &["agents", "gemini"],
        "claude" => &["claude"],
        "grok" => &["claude", "grok"],
        "antigravity" => &["antigravity", "gemini", "antigravity-cli"],
        _ => &[],
    }
}

fn place(id: &str) -> &'static Place {
    PLACES.iter().find(|p| p.id == id).expect("a place")
}

fn label(agent: &str) -> &str {
    match agent {
        "claude" => "Claude",
        "codex" => "Codex",
        "gemini" => "Gemini",
        "antigravity" => "Antigravity",
        "grok" => "Grok",
        other => other,
    }
}

/// The places a skill is to be in for every agent but those `off` to have
/// it once: each read by none it is off for, nor by one given it already.
pub(crate) fn choose(off: &[String]) -> Result<Vec<&'static Place>, String> {
    let have: Vec<&str> = AGENTS
        .iter()
        .copied()
        .filter(|a| !off.iter().any(|o| o == a))
        .collect();
    if have.is_empty() {
        return Err("No agent would have it: remove it instead".into());
    }
    let mut chosen: Vec<&'static Place> = Vec::new();
    for agent in ["codex", "gemini", "claude", "grok", "antigravity"] {
        if !have.contains(&agent) || chosen.iter().any(|p| p.read_by.contains(&agent)) {
            continue;
        }
        let pick = places_for(agent).iter().map(|id| place(id)).find(|p| {
            // Grok and Antigravity read it twice unharmed: they take one of a name.
            p.read_by.iter().all(|a| have.contains(a))
                && !chosen.iter().any(|c| {
                    c.read_by
                        .iter()
                        .any(|a| !matches!(*a, "grok" | "antigravity") && p.read_by.contains(a))
                })
        });
        let Some(pick) = pick else {
            let with = places_for(agent)
                .iter()
                .flat_map(|id| place(id).read_by.iter().copied())
                .find(|a| *a != agent && !have.contains(a))
                .unwrap_or("another agent");
            return Err(format!(
                "{} reads skills where {} does: it cannot have one {} does not",
                label(agent),
                label(with),
                label(with)
            ));
        };
        chosen.push(pick);
    }
    Ok(chosen)
}

/// Turns skill `name` on or off for `agent`: the places of the agents that
/// have it each hold it once (its folder, or a link to it), the others none.
/// Every agent again: it is shared ([`share`]). What is turned off is
/// remembered, for [`sync`] to leave it so.
pub(crate) fn set_agent(user: &Path, home: &Path, name: &str, agent: &str, on: bool) -> Result<(), String> {
    if !AGENTS.contains(&agent) {
        return Err(format!("No agent {agent}"));
    }
    let copies: Vec<Copy> = all_copies(user)
        .into_iter()
        .filter(|c| c.name == name)
        .collect();
    if copies.is_empty() {
        return Err(format!("{name} is not there"));
    }
    leave_to_magpie(user, &copies, name)?;
    let global = copies.iter().find(|c| c.place.id == "agents");
    let primary = global
        .or_else(|| copies.iter().find(|c| !c.link))
        .unwrap_or(&copies[0]);
    // Off for: as remembered, else (one never turned off) those without it.
    let mut off: Vec<String> = turned_off(home).remove(name).unwrap_or_else(|| {
        if global.is_some() {
            Vec::new()
        } else {
            AGENTS
                .iter()
                .filter(|a| !copies.iter().any(|c| c.place.read_by.contains(a)))
                .map(|a| (*a).to_owned())
                .collect()
        }
    });
    off.retain(|a| a != agent);
    if !on {
        off.push(agent.to_owned());
    }
    // On: with those that read the same place, if it cannot be alone.
    let mut picked = choose(&off);
    if on {
        for id in places_for(agent) {
            if picked.is_ok() {
                break;
            }
            let fewer: Vec<String> = off
                .iter()
                .filter(|a| !place(id).read_by.contains(&a.as_str()))
                .cloned()
                .collect();
            if let Ok(places) = choose(&fewer) {
                off = fewer;
                picked = Ok(places);
            }
        }
    }
    off.sort_by_key(|a| AGENTS.iter().position(|x| x == a));
    if off.is_empty() {
        return share(user, home, name, &primary.path);
    }
    let chosen = picked?;
    let here = |p: &Place| p.id == "agents" || user.join(p.dir).parent().is_some_and(Path::is_dir);
    if on && !chosen.iter().any(|p| p.read_by.contains(&agent) && here(p)) {
        return Err(format!("{} is not set up on this Mac", label(agent)));
    }
    let aside = backup(home);
    // Where its folder is to be: where it is, if that is still for it.
    let target = if primary.link {
        primary.real.clone()
    } else if chosen.iter().any(|p| p.id == primary.place.id) {
        primary.path.clone()
    } else {
        let into = chosen
            .iter()
            .find(|p| here(p))
            .ok_or("None of those agents is set up on this Mac")?;
        let to = user.join(into.dir).join(name);
        if to.symlink_metadata().is_ok() {
            match copies.iter().find(|c| c.path == to) {
                Some(c) if c.link => fs::remove_file(&to).map_err(|e| e.to_string())?,
                _ => move_aside(&to, &aside, into.id)?,
            }
        }
        fs::create_dir_all(user.join(into.dir)).map_err(|e| e.to_string())?;
        fs::rename(&primary.path, &to).map_err(|error| {
            format!(
                "Moving {} to {}: {error}",
                primary.path.display(),
                to.display()
            )
        })?;
        to
    };
    let target_real = target.canonicalize().map_err(|e| e.to_string())?;
    // Copies where none is wanted go; where one is, a link to it.
    for copy in &copies {
        if copy.path == target || copy.path.symlink_metadata().is_err() {
            continue;
        }
        let wanted = chosen.iter().any(|p| p.id == copy.place.id);
        if wanted && copy.path.canonicalize().is_ok_and(|now| now == target_real) {
            continue;
        }
        if copy.link {
            fs::remove_file(&copy.path).map_err(|e| e.to_string())?;
        } else {
            move_aside(&copy.path, &aside, copy.place.id)?;
        }
    }
    #[cfg(unix)]
    for p in chosen.iter().filter(|p| here(p)) {
        let link = user.join(p.dir).join(name);
        if link == target || link.symlink_metadata().is_ok() {
            continue;
        }
        fs::create_dir_all(user.join(p.dir)).map_err(|e| e.to_string())?;
        std::os::unix::fs::symlink(&target, &link).map_err(|e| e.to_string())?;
    }
    keep_off(home, name, &off)?;
    sync(user, home);
    Ok(())
}

/// Keeps the copy of `name` at `path`, its other copies taken away (links
/// out, folders moved aside); a place that held one is given a link to it
/// where an agent reading there would else be without it.
fn keep_one(user: &Path, home: &Path, name: &str, path: &Path) -> Result<(), String> {
    let copies: Vec<Copy> = all_copies(user)
        .into_iter()
        .filter(|c| c.name == name)
        .collect();
    let chosen = copies
        .iter()
        .find(|c| c.path == path)
        .ok_or_else(|| format!("{name} is not at {}", path.display()))?;
    leave_to_magpie(user, &copies, name)?;
    let target = if chosen.link {
        chosen.real.clone()
    } else {
        chosen.path.clone()
    };
    let aside = backup(home);
    let (kept, gone): (Vec<&Copy>, Vec<&Copy>) = copies.iter().partition(|c| c.real == chosen.real);
    let mut covered: Vec<&str> = kept
        .iter()
        .flat_map(|c| c.place.read_by.iter().copied())
        .collect();
    for copy in gone {
        if copy.path.symlink_metadata().is_err() {
            continue;
        }
        if copy.link {
            fs::remove_file(&copy.path).map_err(|e| e.to_string())?;
        } else {
            move_aside(&copy.path, &aside, copy.place.id)?;
        }
        #[cfg(unix)]
        if copy.place.read_by.iter().any(|a| !covered.contains(a)) {
            std::os::unix::fs::symlink(&target, &copy.path).map_err(|e| e.to_string())?;
            covered.extend(copy.place.read_by.iter().copied());
        }
    }
    sync(user, home);
    Ok(())
}

/// What was moved aside, a folder for each time: when, how much.
fn backups(home: &Path) -> Value {
    fn size(path: &Path) -> u64 {
        let Ok(meta) = path.symlink_metadata() else {
            return 0;
        };
        if !meta.is_dir() {
            return meta.len();
        }
        fs::read_dir(path)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| size(&entry.path()))
            .sum()
    }
    let dir = home.join("skills-backup");
    let mut list: Vec<Value> = fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| {
            let path = entry.path();
            let at = chrono::NaiveDateTime::parse_from_str(
                &entry.file_name().to_string_lossy(),
                "%Y-%m-%d-%H%M%S",
            )
            .ok()
            .and_then(|at| at.and_local_timezone(chrono::Local).single())
            .map(|at| at.timestamp_millis());
            json!({"path": path, "at": at, "size": size(&path)})
        })
        .collect();
    list.sort_by_key(|b| std::cmp::Reverse(b["at"].as_i64()));
    let total: u64 = list.iter().filter_map(|b| b["size"].as_u64()).sum();
    json!({"backups": list, "dir": dir, "size": total})
}

/// Deletes the backups older than `days` (all of them: 0).
fn clear_backups(home: &Path, days: u64) -> Result<usize, String> {
    let delta_ms = i64::try_from(days)
        .ok()
        .and_then(|d| d.checked_mul(24 * 60 * 60 * 1000))
        .unwrap_or(i64::MAX);
    let before = chrono::Local::now()
        .timestamp_millis()
        .saturating_sub(delta_ms);
    let mut cleared = 0;
    for backup in backups(home)["backups"].as_array().into_iter().flatten() {
        let old = days == 0 || backup["at"].as_i64().is_some_and(|at| at < before);
        let Some(path) = backup["path"].as_str().map(PathBuf::from) else {
            continue;
        };
        if old && path.starts_with(home.join("skills-backup")) {
            fs::remove_dir_all(&path).map_err(|e| e.to_string())?;
            cleared += 1;
        }
    }
    Ok(cleared)
}

/// Says, of each skill listed, the agents it is turned off for.
pub(crate) fn mark_off(home: &Path, payload: &mut Value) {
    let off = turned_off(home);
    for skill in payload["skills"].as_array_mut().into_iter().flatten() {
        if let Some(these) = skill["name"].as_str().and_then(|name| off.get(name)) {
            skill["off"] = json!(these);
        }
    }
}

/// Takes every copy of `name` away: links taken out, folders moved aside.
fn remove(user: &Path, home: &Path, aside: &Path, name: &str) -> Result<(), String> {
    let copies: Vec<Copy> = all_copies(user)
        .into_iter()
        .filter(|c| c.name == name)
        .collect();
    if copies.is_empty() {
        return Err(format!("{name} is not there"));
    }
    leave_to_magpie(user, &copies, name)?;
    for copy in copies {
        // Gone already: the same folder seen from two places.
        if copy.path.symlink_metadata().is_err() {
            continue;
        }
        if copy.link {
            fs::remove_file(&copy.path).map_err(|e| e.to_string())?;
        } else {
            move_aside(&copy.path, aside, copy.place.id)?;
        }
    }
    keep_off(home, name, &[])?;
    sync(user, home);
    Ok(())
}

/// Starts a skill in the global place: its `SKILL.md`, to be written.
fn create(user: &Path, home: &Path, name: &str, about: &str) -> Result<PathBuf, String> {
    if !new_name(name) {
        return Err("A skill's name is lower case letters, digits and hyphens".into());
    }
    if all_copies(user).iter().any(|c| c.name == name) {
        return Err(format!("{name} is there already"));
    }
    let about = about.split_whitespace().collect::<Vec<_>>().join(" ");
    if about.is_empty() {
        return Err("Say what it is for: agents choose a skill by its description".into());
    }
    let dir = user.join(GLOBAL).join(name);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let quoted = about.replace('\\', "\\\\").replace('"', "\\\"");
    let file = dir.join("SKILL.md");
    fs::write(
        &file,
        format!(
            "---\nname: {name}\ndescription: \"{quoted}\"\n---\n\n# {name}\n\nWhat to do, step by step.\n"
        ),
    )
    .map_err(|e| e.to_string())?;
    sync(user, home);
    Ok(file)
}

/// The skills in `root`: itself if it is one, else the folders under it
/// with a `SKILL.md` (a repository's `skills/`, `.claude/skills/` …).
fn found_in(root: &Path) -> Vec<PathBuf> {
    fn walk(dir: &Path, depth: u8, found: &mut Vec<PathBuf>) {
        if dir.join("SKILL.md").is_file() {
            found.push(dir.to_owned());
            return;
        }
        if depth == 0 {
            return;
        }
        let mut entries: Vec<_> = fs::read_dir(dir).into_iter().flatten().flatten().collect();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let name = entry.file_name();
            if name == ".git" || name == "node_modules" {
                continue;
            }
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                walk(&entry.path(), depth - 1, found);
            }
        }
    }
    let mut found = Vec::new();
    walk(root, 4, &mut found);
    found
}

/// Copies a skill's folder: links as links, git's own left out.
fn copy_dir(from: &Path, to: &Path) -> io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        if entry.file_name() == ".git" {
            continue;
        }
        let (source, target) = (entry.path(), to.join(entry.file_name()));
        let kind = entry.file_type()?;
        if kind.is_symlink() {
            #[cfg(unix)]
            std::os::unix::fs::symlink(fs::read_link(&source)?, &target)?;
        } else if kind.is_dir() {
            copy_dir(&source, &target)?;
        } else {
            fs::copy(&source, &target)?;
        }
    }
    Ok(())
}

/// Where skills are brought in from while they are picked.
fn incoming(home: &Path) -> PathBuf {
    home.join("skills-incoming")
}

/// A git address, the branch and the folder in it that `source` means:
/// `owner/repo`, `owner/repo/path`, a GitHub page's address (`…/tree/main/
/// skills/x`) or any address git takes.
fn git_source(source: &str) -> (String, Option<String>, Option<String>) {
    let source = source.trim().trim_end_matches('/');
    let github = |owner: &str, repo: &str| {
        format!(
            "https://github.com/{owner}/{}.git",
            repo.trim_end_matches(".git")
        )
    };
    if let Some(rest) = source.strip_prefix("https://github.com/") {
        let parts: Vec<&str> = rest.split('/').collect();
        if parts.len() >= 2 {
            let (branch, path) = if parts.len() >= 4 && matches!(parts[2], "tree" | "blob") {
                (
                    Some(parts[3].to_owned()),
                    Some(parts[4..].join("/")).filter(|p| !p.is_empty()),
                )
            } else {
                (None, Some(parts[2..].join("/")).filter(|p| !p.is_empty()))
            };
            return (github(parts[0], parts[1]), branch, path);
        }
    }
    let plain = !source.contains("://") && !source.contains('@') && !source.contains(':');
    let parts: Vec<&str> = source.split('/').collect();
    if plain && parts.len() >= 2 && parts.iter().all(|p| !p.is_empty() && !p.starts_with('.')) {
        let path = Some(parts[2..].join("/")).filter(|p| !p.is_empty());
        return (github(parts[0], parts[1]), None, path);
    }
    (source.to_owned(), None, None)
}

/// The skills `source` has, to pick from: a folder of this Mac, or a git
/// repository fetched into [`incoming`] till they are installed.
async fn scan(user: &Path, home: &Path, source: &str) -> Result<Value, String> {
    let source = source.trim();
    if source.is_empty() || source.starts_with('-') {
        return Err("Give a folder, or a GitHub repository like owner/repo".into());
    }
    let local = match source.strip_prefix("~/") {
        Some(rest) => Some(user.join(rest)),
        None => Some(PathBuf::from(source)).filter(|path| path.is_absolute()),
    };
    let root = if let Some(folder) = local {
        if !folder.is_dir() {
            return Err(format!("{} is not a folder", folder.display()));
        }
        folder
    } else {
        let (address, branch, path) = git_source(source);
        let fetched = incoming(home);
        // What was fetched before and never installed goes now.
        let _ = fs::remove_dir_all(&fetched);
        fs::create_dir_all(&fetched).map_err(|e| e.to_string())?;
        let into = fetched.join(crate::state::id());
        let into_text = into.to_str().ok_or("Invalid service home")?.to_owned();
        let mut args = vec!["clone", "--depth", "1"];
        if let Some(branch) = branch.as_deref() {
            args.extend(["--branch", branch]);
        }
        args.extend(["--", address.as_str(), into_text.as_str()]);
        crate::plugin::git(&args, &fetched).await?;
        match path {
            Some(path)
                if !path.is_empty()
                    && !Path::new(&path).is_absolute()
                    && !path.starts_with('/')
                    && !path.starts_with('\\')
                    && !path.split('/').any(|part| part == "..") =>
            {
                into.join(path)
            }
            _ => into,
        }
    };
    let installed: std::collections::HashSet<String> = all_copies(user)
        .into_iter()
        .map(|c| c.name)
        .collect();
    let skills: Vec<Value> = found_in(&root)
        .into_iter()
        .filter_map(|dir| {
            let name = dir.file_name()?.to_str()?.to_owned();
            usable_name(&name).then(|| {
                let there = installed.contains(&name);
                json!({"name":name,"description":description(&dir),"path":dir,"there":there})
            })
        })
        .collect();
    if skills.is_empty() {
        return Err("No skill there: a skill is a folder with a SKILL.md".into());
    }
    Ok(json!({"skills": skills}))
}

/// Copies the skills at `paths` (from a [`scan`]) into the global place;
/// one of a name there already is moved aside first.
pub(crate) fn install(user: &Path, home: &Path, paths: &[PathBuf]) -> Result<Vec<String>, String> {
    let global = user.join(GLOBAL);
    let aside = backup(home);
    let mut added = Vec::new();
    for from in paths {
        let name = from
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| usable_name(name))
            .ok_or_else(|| format!("{} is not a skill", from.display()))?;
        if !from.join("SKILL.md").is_file() {
            return Err(format!("{} is not a skill", from.display()));
        }
        let target = global.join(name);
        if target.symlink_metadata().is_ok() {
            move_aside(&target, &aside, "agents")?;
        }
        copy_dir(from, &target).map_err(|e| format!("Copying {name}: {e}"))?;
        keep_off(home, name, &[])?;
        added.push(name.to_owned());
    }
    let _ = fs::remove_dir_all(incoming(home));
    sync(user, home);
    Ok(added)
}

/// `skills/…` requests: `list`; `share` (`items`, each a `name` and the
/// `path` of the copy to make global); `agents` (`name`, `agent`, `on`);
/// `keep` (`name`, the `path` of the copy kept); `clean-links`; `backups`,
/// `backups/clear` (`olderThanDays`, 0 for all); `usage`;
/// `remove` (`names`); `create`
/// (`name`, `description`); `scan` (`source`: a folder or git) and
/// `install` (`paths` it found).
/// Skills looked at here: from now on Aries links them for the agents.
fn in_use(home: &Path) -> Result<(), String> {
    if !home.join(IN_USE).is_file() {
        crate::state::write(home, IN_USE, b"{\"linking\":true}\n").map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub async fn handle(home: &Path, request: &Value) -> Result<Value, String> {
    let user = user_home();
    let kind = request["type"].as_str().unwrap_or_default();
    in_use(home)?;
    if let Some(answer) = crate::skills_market::handle(&user, home, request).await {
        let mut payload = answer?;
        mark_off(home, &mut payload);
        payload["requestId"] = request["requestId"].clone();
        return Ok(envelope(&format!("{kind}/response"), payload));
    }
    if kind == "skills/usage" {
        let home_owned = home.to_owned();
        let mut payload =
            tokio::task::spawn_blocking(move || crate::skills_usage::usage(&user, &home_owned))
                .await
                .map_err(|e| e.to_string())?;
        payload["requestId"] = request["requestId"].clone();
        return Ok(envelope("skills/usage/response", payload));
    }
    if kind == "skills/scan" {
        let mut payload = scan(&user, home, request["source"].as_str().unwrap_or_default()).await?;
        payload["requestId"] = request["requestId"].clone();
        return Ok(envelope("skills/scan/response", payload));
    }
    handle_in(&user, home, request)
}

fn handle_in(user: &Path, home: &Path, request: &Value) -> Result<Value, String> {
    let kind = request["type"].as_str().unwrap_or_default();
    in_use(home)?;
    let mut payload = match kind {
        "skills/list" => {
            sync(user, home);
            listed(user)
        }
        "skills/share" => {
            // Several at once; one that cannot be shared does not stop the rest.
            let items = request["items"]
                .as_array()
                .cloned()
                .unwrap_or_else(|| vec![json!({"name":request["name"],"path":request["path"]})]);
            let mut failed = Vec::new();
            for item in &items {
                let name = item["name"].as_str().unwrap_or_default();
                let path = item["path"].as_str().unwrap_or_default();
                let done = if usable_name(name) {
                    share(user, home, name, Path::new(path))
                } else {
                    Err("No such skill".into())
                };
                if let Err(error) = done {
                    failed.push(json!({"name":name,"error":error}));
                }
            }
            if failed.len() == items.len() && !items.is_empty() {
                return Err(failed[0]["error"].as_str().unwrap_or_default().to_owned());
            }
            let mut list = listed(user);
            list["failed"] = json!(failed);
            list
        }
        "skills/remove" => {
            let aside = backup(home);
            for name in request["names"].as_array().into_iter().flatten() {
                let name = name.as_str().unwrap_or_default();
                if !usable_name(name) {
                    return Err("No such skill".into());
                }
                remove(user, home, &aside, name)?;
                crate::skills_market::forget(home, &[name.to_owned()]);
            }
            let mut list = listed(user);
            list["backup"] = json!(aside);
            list
        }
        "skills/agents" => {
            let name = request["name"].as_str().unwrap_or_default();
            if !usable_name(name) {
                return Err("No such skill".into());
            }
            set_agent(
                user,
                home,
                name,
                request["agent"].as_str().unwrap_or_default(),
                request["on"].as_bool().unwrap_or(true),
            )?;
            listed(user)
        }
        "skills/keep" => {
            let name = request["name"].as_str().unwrap_or_default();
            if !usable_name(name) {
                return Err("No such skill".into());
            }
            keep_one(
                user,
                home,
                name,
                Path::new(request["path"].as_str().unwrap_or_default()),
            )?;
            listed(user)
        }
        "skills/clean-links" => {
            let mut cleaned = Vec::new();
            for path in broken_links(user) {
                fs::remove_file(&path).map_err(|e| e.to_string())?;
                cleaned.push(path);
            }
            let mut list = listed(user);
            list["cleaned"] = json!(cleaned);
            list
        }
        "skills/backups" => backups(home),
        "skills/backups/clear" => {
            let cleared = clear_backups(home, request["olderThanDays"].as_u64().unwrap_or(30))?;
            let mut list = backups(home);
            list["cleared"] = json!(cleared);
            list
        }
        "skills/create" => {
            let file = create(
                user,
                home,
                request["name"].as_str().unwrap_or_default().trim(),
                request["description"].as_str().unwrap_or_default(),
            )?;
            let mut list = listed(user);
            list["file"] = json!(file);
            list
        }
        "skills/install" => {
            let paths: Vec<PathBuf> = request["paths"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(PathBuf::from)
                .collect();
            if paths.is_empty() {
                return Err("Pick a skill to add".into());
            }
            let added = install(user, home, &paths)?;
            // From a folder or git now, not where it was said to be from.
            crate::skills_market::forget(home, &added);
            let mut list = listed(user);
            list["added"] = json!(added);
            list
        }
        _ => return Err(format!("Unknown request {kind}")),
    };
    crate::skills_market::annotate(home, &mut payload);
    mark_off(home, &mut payload);
    payload["requestId"] = request["requestId"].clone();
    Ok(envelope(&format!("{kind}/response"), payload))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn skill(dir: &Path, about: &str) {
        fs::create_dir_all(dir).unwrap();
        fs::write(
            dir.join("SKILL.md"),
            format!("---\nname: x\ndescription: {about}\n---\nBody\n"),
        )
        .unwrap();
    }

    fn ask(user: &Path, home: &Path, kind: &str, fields: Value) -> Value {
        let mut request = fields;
        request["type"] = json!(kind);
        handle_in(user, home, &request).unwrap()["message"]["payload"].clone()
    }

    fn find<'a>(list: &'a Value, name: &str) -> &'a Value {
        list["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == name)
            .unwrap()
    }

    #[test]
    fn a_skill_is_said_to_be_where_it_is_and_who_has_it() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let u = user.path();
        skill(&u.join(".claude/skills/teable-prod-query"), "Query prod");
        skill(&u.join(".codex/skills/hatch-pet"), "Pets");
        fs::create_dir_all(u.join(".claude/skills/synced/uuid")).unwrap();
        fs::create_dir_all(u.join(".codex/skills/.system/x")).unwrap();
        let list = ask(u, home.path(), "skills/list", json!({}));
        let names: Vec<_> = list["skills"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["name"].clone())
            .collect();
        assert_eq!(
            names,
            vec![json!("hatch-pet"), json!("teable-prod-query")],
            "only folders with a SKILL.md"
        );
        let teable = find(&list, "teable-prod-query");
        assert_eq!(teable["description"], "Query prod");
        assert!(teable["updated"].as_u64().is_some());
        assert_eq!(teable["global"], false);
        assert_eq!(teable["agents"]["claude"], true);
        assert_eq!(teable["agents"]["grok"], true, "Grok reads Claude's");
        assert_eq!(teable["agents"]["codex"], false);
        assert_eq!(find(&list, "hatch-pet")["agents"]["codex"], true);
        assert_eq!(
            teable["copies"][0]["shown"],
            "~/.claude/skills/teable-prod-query"
        );
    }

    #[test]
    fn a_shared_skill_moves_to_the_global_place_and_every_agent_has_it() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let u = user.path();
        fs::create_dir_all(u.join(".gemini/config")).unwrap();
        let mine = u.join(".claude/skills/teable-prod-query");
        skill(&mine, "Query prod");
        fs::write(mine.join("query.sh"), "echo hi").unwrap();
        // The same again in Codex's, and an older one in Antigravity's.
        skill(&u.join(".codex/skills/teable-prod-query"), "Query prod");
        fs::write(
            u.join(".codex/skills/teable-prod-query/query.sh"),
            "echo hi",
        )
        .unwrap();
        skill(&u.join(".gemini/config/skills/teable-prod-query"), "Old");
        let list = ask(u, home.path(), "skills/list", json!({}));
        let before = find(&list, "teable-prod-query");
        assert_eq!(before["versions"], 2, "two the same, one other");

        let list = ask(
            u,
            home.path(),
            "skills/share",
            json!({"name":"teable-prod-query","path":mine}),
        );
        let after = find(&list, "teable-prod-query");
        assert_eq!(after["global"], true);
        for agent in AGENTS {
            assert_eq!(after["agents"][agent], true, "{agent}");
        }
        assert_eq!(after["versions"], 1);
        let global = u.join(".agents/skills/teable-prod-query");
        assert!(
            global.join("query.sh").is_file()
                && !global.symlink_metadata().unwrap().file_type().is_symlink()
        );
        assert_eq!(
            fs::read_link(&mine).unwrap(),
            global,
            "a link left where it was"
        );
        assert_eq!(
            fs::read_link(u.join(".gemini/config/skills/teable-prod-query")).unwrap(),
            global,
            "Antigravity's, linked"
        );
        // Codex reads the global place: its copy is aside, not linked.
        assert!(
            u.join(".codex/skills/teable-prod-query")
                .symlink_metadata()
                .is_err()
        );
        let aside: Vec<_> = fs::read_dir(home.path().join("skills-backup"))
            .unwrap()
            .flatten()
            .collect();
        assert_eq!(aside.len(), 1);
        let kept = aside[0].path();
        assert_eq!(
            description(&kept.join("antigravity/teable-prod-query")),
            "Old",
            "the other version is kept aside"
        );
        assert!(kept.join("codex/teable-prod-query/query.sh").is_file());
    }

    #[test]
    fn global_skills_are_linked_where_nothing_of_their_name_is() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let u = user.path();
        fs::create_dir_all(u.join(".claude")).unwrap();
        skill(&u.join(".agents/skills/apple-design"), "Design");
        skill(&u.join(".agents/skills/glasser"), "Data");
        skill(&u.join(".claude/skills/glasser"), "Claude's own glasser");
        let list = ask(u, home.path(), "skills/list", json!({}));
        assert_eq!(
            fs::read_link(u.join(".claude/skills/apple-design")).unwrap(),
            u.join(".agents/skills/apple-design")
        );
        assert_eq!(
            description(&u.join(".claude/skills/glasser")),
            "Claude's own glasser",
            "what is Claude's own is never replaced unasked"
        );
        assert_eq!(find(&list, "glasser")["versions"], 2);
        assert!(
            u.join(".gemini/config/skills").symlink_metadata().is_err(),
            "no Antigravity, no folder made for it"
        );
        // Gone from the global place: its link goes too.
        fs::remove_dir_all(u.join(".agents/skills/apple-design")).unwrap();
        sync(u, home.path());
        assert!(
            u.join(".claude/skills/apple-design")
                .symlink_metadata()
                .is_err()
        );
    }

    #[test]
    fn a_skill_kept_by_something_else_is_linked_to_not_moved() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let u = user.path();
        let elsewhere = u.join(".local/share/ego/ego-skills");
        skill(&elsewhere, "Browser");
        fs::create_dir_all(u.join(".claude/skills")).unwrap();
        symlink(&elsewhere, u.join(".claude/skills/ego-browser")).unwrap();
        ask(
            u,
            home.path(),
            "skills/share",
            json!({"name":"ego-browser","path":u.join(".claude/skills/ego-browser")}),
        );
        assert_eq!(
            fs::read_link(u.join(".agents/skills/ego-browser")).unwrap(),
            elsewhere.canonicalize().unwrap()
        );
        assert_eq!(
            fs::read_link(u.join(".claude/skills/ego-browser")).unwrap(),
            elsewhere
        );
        assert!(elsewhere.join("SKILL.md").is_file());
        // Shared from Codex's: Codex reads the global place, no link left.
        skill(&u.join(".codex/skills/hatch-pet"), "Pets");
        ask(
            u,
            home.path(),
            "skills/share",
            json!({"name":"hatch-pet","path":u.join(".codex/skills/hatch-pet")}),
        );
        assert!(u.join(".agents/skills/hatch-pet/SKILL.md").is_file());
        assert!(
            u.join(".codex/skills/hatch-pet")
                .symlink_metadata()
                .is_err()
        );
        let bad = handle_in(
            u,
            home.path(),
            &json!({"type":"skills/share","name":"ego-browser","path":"/etc"}),
        );
        assert!(bad.is_err(), "only a copy that was listed");
    }

    #[test]
    fn a_skill_magpie_keeps_is_said_to_be_and_left_to_it() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let (user, home) = (user.path(), home.path());
        let kept = user.join(".config/magpie/library/skills/draw");
        skill(&kept, "Draw diagrams");
        fs::write(
            user.join(".config/magpie/library.json"),
            r#"{"applied":{}}"#,
        )
        .unwrap();
        fs::create_dir_all(user.join(".claude/skills")).unwrap();
        symlink(&kept, user.join(".claude/skills/draw")).unwrap();
        skill(&user.join(".codex/skills/notes"), "Keep notes");
        let list = ask(user, home, "skills/list", json!({}));
        assert_eq!(find(&list, "draw")["magpie"], true);
        assert_eq!(find(&list, "notes")["magpie"], false);
        let mut request = json!({"type":"skills/remove","names":["draw"]});
        assert!(handle_in(user, home, &request).is_err());
        request =
            json!({"type":"skills/share","name":"draw","path":user.join(".claude/skills/draw")});
        assert!(handle_in(user, home, &request).is_err());
        assert!(kept.join("SKILL.md").is_file() && user.join(".claude/skills/draw").exists());
    }

    #[test]
    fn the_agents_folders_are_left_alone_till_skills_are_looked_at_here() {
        let home = tempfile::tempdir().unwrap();
        // Not looked at: nothing done, whatever HOME is.
        for_session(home.path(), "claude", &json!({}));
        assert!(!home.path().join(IN_USE).exists());
        let user = tempfile::tempdir().unwrap();
        ask(user.path(), home.path(), "skills/list", json!({}));
        assert!(home.path().join(IN_USE).is_file());
    }

    #[test]
    fn a_removed_skill_is_moved_aside_and_its_links_go() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let u = user.path();
        fs::create_dir_all(u.join(".claude")).unwrap();
        skill(&u.join(".agents/skills/old"), "Old");
        skill(&u.join(".codex/skills/old"), "Old in Codex");
        let elsewhere = u.join("kept-by-a-tool");
        skill(&elsewhere, "Tool's");
        symlink(&elsewhere, u.join(".agents/skills/tools")).unwrap();
        ask(u, home.path(), "skills/list", json!({}));
        assert!(u.join(".claude/skills/old").symlink_metadata().is_ok());
        let list = ask(
            u,
            home.path(),
            "skills/remove",
            json!({"names":["old","tools"]}),
        );
        assert!(list["skills"].as_array().unwrap().is_empty());
        for gone in [
            ".agents/skills/old",
            ".claude/skills/old",
            ".codex/skills/old",
            ".agents/skills/tools",
        ] {
            assert!(u.join(gone).symlink_metadata().is_err(), "{gone}");
        }
        assert!(
            elsewhere.join("SKILL.md").is_file(),
            "what a tool keeps is only unlinked"
        );
        let backup = PathBuf::from(list["backup"].as_str().unwrap());
        assert_eq!(description(&backup.join("agents/old")), "Old");
        assert_eq!(description(&backup.join("codex/old")), "Old in Codex");
    }

    #[test]
    fn a_new_skill_starts_global_with_its_description() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let u = user.path();
        let made = ask(
            u,
            home.path(),
            "skills/create",
            json!({"name":"deploy-notes","description":"Writes release notes: \"short\"\nand plain"}),
        );
        let file = PathBuf::from(made["file"].as_str().unwrap());
        assert_eq!(file, u.join(".agents/skills/deploy-notes/SKILL.md"));
        assert_eq!(find(&made, "deploy-notes")["global"], true);
        assert!(
            fs::read_to_string(&file)
                .unwrap()
                .contains("name: deploy-notes")
        );
        for (name, about) in [("Deploy", "x"), ("deploy-notes", "x"), ("ok-name", " ")] {
            let bad = handle_in(
                u,
                home.path(),
                &json!({"type":"skills/create","name":name,"description":about}),
            );
            assert!(bad.is_err(), "{name}");
        }
    }

    #[test]
    fn several_are_shared_at_once_and_one_that_cannot_be_is_said() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let u = user.path();
        skill(&u.join(".claude/skills/a"), "A");
        skill(&u.join(".codex/skills/b"), "B");
        let list = ask(
            u,
            home.path(),
            "skills/share",
            json!({"items":[
                {"name":"a","path":u.join(".claude/skills/a")},
                {"name":"b","path":u.join(".codex/skills/b")},
                {"name":"c","path":"/nowhere"}]}),
        );
        assert_eq!(find(&list, "a")["global"], true);
        assert_eq!(find(&list, "b")["global"], true);
        assert_eq!(list["failed"][0]["name"], "c");
    }

    #[test]
    fn a_source_is_read_as_github_or_as_git() {
        assert_eq!(
            git_source("vercel-labs/agent-skills"),
            (
                "https://github.com/vercel-labs/agent-skills.git".into(),
                None,
                None
            )
        );
        assert_eq!(
            git_source("anthropics/skills/skills/pdf"),
            (
                "https://github.com/anthropics/skills.git".into(),
                None,
                Some("skills/pdf".into())
            )
        );
        assert_eq!(
            git_source("https://github.com/anthropics/skills/tree/main/skills/pdf/"),
            (
                "https://github.com/anthropics/skills.git".into(),
                Some("main".into()),
                Some("skills/pdf".into())
            )
        );
        assert_eq!(
            git_source("git@github.com:me/mine.git"),
            ("git@github.com:me/mine.git".into(), None, None)
        );
    }

    #[test]
    fn skills_are_found_in_a_folder_or_a_repository_and_installed_global() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let u = user.path();
        // A repository with skills under `skills/` and `.claude/skills/`.
        let repo = tempfile::tempdir().unwrap();
        let r = repo.path();
        skill(&r.join("skills/pdf"), "PDFs");
        fs::write(r.join("skills/pdf/fill.py"), "print(1)").unwrap();
        skill(&r.join(".claude/skills/review"), "Review");
        fs::create_dir_all(r.join("node_modules/x")).unwrap();
        skill(&r.join("node_modules/x/nope"), "Not this");
        let git = |args: &[&str]| {
            assert!(
                std::process::Command::new("git")
                    .args(args)
                    .current_dir(r)
                    .output()
                    .unwrap()
                    .status
                    .success()
            );
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["add", "-A"]);
        git(&[
            "-c",
            "user.email=t@t",
            "-c",
            "user.name=t",
            "commit",
            "-qm",
            "skills",
        ]);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let scanned = runtime
            .block_on(scan(u, home.path(), &format!("file://{}", r.display())))
            .unwrap();
        let names: Vec<_> = scanned["skills"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["name"].clone())
            .collect();
        assert_eq!(names, vec![json!("review"), json!("pdf")]);
        let paths: Vec<Value> = scanned["skills"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["path"].clone())
            .collect();
        let done = ask(
            u,
            home.path(),
            "skills/install",
            json!({"paths":[paths[1]]}),
        );
        assert_eq!(done["added"], json!(["pdf"]));
        assert!(u.join(".agents/skills/pdf/fill.py").is_file());
        assert!(
            !home.path().join("skills-incoming").exists(),
            "what was fetched is cleared"
        );
        // A folder of this Mac; a skill there already is said to be.
        let local = runtime
            .block_on(scan(u, home.path(), r.join("skills").to_str().unwrap()))
            .unwrap();
        assert_eq!(local["skills"][0]["there"], true);
        assert!(
            runtime
                .block_on(scan(u, home.path(), "/nowhere/at/all"))
                .is_err()
        );
    }

    #[test]
    fn a_skill_is_turned_off_for_an_agent_and_stays_so() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let (u, h) = (user.path(), home.path());
        for agent in [".claude", ".codex", ".gemini/config"] {
            fs::create_dir_all(u.join(agent)).unwrap();
        }
        skill(&u.join(".agents/skills/chronicle"), "Screen");
        ask(u, h, "skills/list", json!({}));
        assert!(u.join(".claude/skills/chronicle").exists());
        let turn = |agent: &str, on: bool| {
            ask(
                u,
                h,
                "skills/agents",
                json!({"name":"chronicle","agent":agent,"on":on}),
            )
        };
        let list = turn("claude", false);
        assert!(
            u.join(".claude/skills/chronicle")
                .symlink_metadata()
                .is_err()
        );
        assert_eq!(find(&list, "chronicle")["off"], json!(["claude"]));
        assert_eq!(find(&list, "chronicle")["global"], true);
        // Not linked again; Grok reads the global place.
        let list = ask(u, h, "skills/list", json!({}));
        assert!(
            u.join(".claude/skills/chronicle")
                .symlink_metadata()
                .is_err()
        );
        assert_eq!(find(&list, "chronicle")["agents"]["claude"], false);
        assert_eq!(find(&list, "chronicle")["agents"]["grok"], true);
        // Gemini reads only where Antigravity does too.
        let bad = handle_in(
            u,
            h,
            &json!({"type":"skills/agents","name":"chronicle","agent":"antigravity","on":false}),
        );
        assert!(bad.is_err());

        // Codex's alone: out of the global place, which the others read.
        turn("grok", false);
        turn("gemini", false);
        let list = turn("antigravity", false);
        let only = find(&list, "chronicle");
        for agent in AGENTS {
            assert_eq!(only["agents"][agent], agent == "codex", "{agent}");
        }
        assert_eq!(only["global"], false);
        let kept = u.join(".codex/skills/chronicle");
        assert!(
            kept.join("SKILL.md").is_file()
                && !kept.symlink_metadata().unwrap().file_type().is_symlink()
        );
        for gone in [
            ".agents/skills/chronicle",
            ".claude/skills/chronicle",
            ".gemini/skills/chronicle",
            ".gemini/config/skills/chronicle",
        ] {
            assert!(u.join(gone).symlink_metadata().is_err(), "{gone}");
        }
        ask(u, h, "skills/list", json!({}));
        assert!(
            u.join(".claude/skills/chronicle")
                .symlink_metadata()
                .is_err()
        );

        // Claude again: a link to Codex's.
        let list = turn("claude", true);
        assert_eq!(
            fs::read_link(u.join(".claude/skills/chronicle")).unwrap(),
            kept
        );
        assert_eq!(
            find(&list, "chronicle")["agents"]["grok"],
            true,
            "Grok reads Claude's"
        );
        // Grok alone off, Claude on: they read one place.
        let bad = handle_in(
            u,
            h,
            &json!({"type":"skills/agents","name":"chronicle","agent":"grok","on":false}),
        );
        assert!(bad.is_err());
        // Every agent again: Gemini brings Antigravity; shared, nothing remembered.
        let list = turn("gemini", true);
        let all = find(&list, "chronicle");
        assert_eq!(all["global"], true);
        assert!(all.get("off").is_none());
        assert!(u.join(".agents/skills/chronicle/SKILL.md").is_file());
        assert!(
            u.join(".codex/skills/chronicle")
                .symlink_metadata()
                .is_err()
        );
        assert!(u.join(".gemini/config/skills/chronicle").exists());
        assert!(
            fs::read_dir(h.join("skills-backup")).is_err(),
            "nothing moved aside"
        );
    }

    #[test]
    fn each_agent_is_said_to_take_the_copy_it_does() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let (u, h) = (user.path(), home.path());
        skill(&u.join(".agents/skills/x"), "Global");
        skill(&u.join(".codex/skills/x"), "Codex's");
        skill(&u.join(".grok/skills/x"), "Grok's");
        skill(&u.join(".claude/skills/x"), "Claude's");
        let list = ask(u, h, "skills/list", json!({}));
        let x = find(&list, "x");
        let place_of = |agent: &str| -> Vec<String> {
            x["uses"][agent]
                .as_array()
                .unwrap()
                .iter()
                .map(|at| {
                    x["copies"][at.as_u64().unwrap() as usize]["place"]
                        .as_str()
                        .unwrap()
                        .to_owned()
                })
                .collect()
        };
        assert_eq!(place_of("claude"), ["claude"]);
        assert_eq!(place_of("codex"), ["agents", "codex"], "Codex takes both");
        assert_eq!(place_of("gemini"), ["agents"]);
        assert_eq!(place_of("grok"), ["grok"]);
        assert_eq!(place_of("antigravity"), ["agents"]);
    }

    #[test]
    fn one_version_is_kept_and_the_others_aside_with_links_where_wanted() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let (u, h) = (user.path(), home.path());
        fs::create_dir_all(u.join(".claude")).unwrap();
        skill(&u.join(".agents/skills/x"), "Global");
        let mine = u.join(".claude/skills/x");
        skill(&mine, "Claude's own");
        skill(&u.join(".codex/skills/x"), "Codex's");
        let list = ask(u, h, "skills/keep", json!({"name":"x","path":mine}));
        let x = find(&list, "x");
        assert_eq!(x["versions"], 1);
        for agent in AGENTS {
            assert_eq!(x["agents"][agent], true, "{agent}");
        }
        // The global place, read by four, links to the one kept; Codex reads it there.
        assert_eq!(fs::read_link(u.join(".agents/skills/x")).unwrap(), mine);
        assert!(u.join(".codex/skills/x").symlink_metadata().is_err());
        assert_eq!(description(&mine), "Claude's own");
        let aside = fs::read_dir(h.join("skills-backup"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert_eq!(description(&aside.join("agents/x")), "Global");
        assert_eq!(description(&aside.join("codex/x")), "Codex's");
    }

    #[test]
    fn broken_links_and_bad_skills_are_said_and_links_cleaned() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let (u, h) = (user.path(), home.path());
        fs::create_dir_all(u.join(".codex/skills")).unwrap();
        symlink(u.join("gone"), u.join(".codex/skills/gone")).unwrap();
        let odd = u.join(".codex/skills/odd");
        fs::create_dir_all(&odd).unwrap();
        fs::write(odd.join("SKILL.md"), "---\nname: other\n---\nBody\n").unwrap();
        let list = ask(u, h, "skills/list", json!({}));
        assert_eq!(list["broken"].as_array().unwrap().len(), 1);
        assert_eq!(
            find(&list, "odd")["copies"][0]["problems"],
            json!(["no-description", "name-differs"])
        );
        let list = ask(u, h, "skills/clean-links", json!({}));
        assert!(list["broken"].as_array().unwrap().is_empty());
        assert!(u.join(".codex/skills/gone").symlink_metadata().is_err());
    }

    #[test]
    fn old_backups_are_told_and_cleared() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let old = h.join("skills-backup/2020-01-01-000000/agents/x");
        skill(&old, "Old");
        let recent = backup(h).join("agents/y");
        skill(&recent, "New");
        let user = tempfile::tempdir().unwrap();
        let list = ask(user.path(), h, "skills/backups", json!({}));
        assert_eq!(list["backups"].as_array().unwrap().len(), 2);
        assert!(list["size"].as_u64().unwrap() > 0);
        let list = ask(
            user.path(),
            h,
            "skills/backups/clear",
            json!({"olderThanDays":30}),
        );
        assert_eq!(list["cleared"], 1);
        assert!(!old.exists() && recent.exists());
    }

    #[test]
    fn a_folded_description_is_read_whole() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("SKILL.md"),
            "---\nname: a\ndescription: >\n  Reads prod.\n  Read-only.\nother: x\n---\n",
        )
        .unwrap();
        assert_eq!(description(dir.path()), "Reads prod. Read-only.");
    }
}
