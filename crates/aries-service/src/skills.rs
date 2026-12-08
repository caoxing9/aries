//! Skills every agent has, whatever its provider.
//!
//! A skill is a folder with a `SKILL.md`, as each of the agents keeps
//! them, each in its own place: Claude in `~/.claude/skills`, Codex in
//! `~/.codex/skills`, and so on. One kept in `~/.agents/skills`, the place
//! the agents share by convention, is global: Codex and the Gemini CLI read
//! it as it is, and Aries links each one there into the places of those
//! that do not (Claude's, which Grok reads too, and Antigravity's), where
//! nothing of its name is, so they have it inside and outside Aries alike.
//!
//! Shared from where it is, a skill moves to `~/.agents/skills`, a link left
//! behind where its agents need one; its other copies, of another version or in the way of a
//! link, are moved aside to `<home>/skills-backup`, never deleted; so is
//! one removed. More come from a folder of this Mac or from git.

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
const AGENTS: [&str; 5] = ["claude", "codex", "gemini", "antigravity", "grok"];

/// A place an agent keeps skills, under the user's home folder.
struct Place {
    id: &'static str,
    dir: &'static str,
    /// The agents that read it.
    read_by: &'static [&'static str],
    /// Whether global skills are linked into it (its agents do not read
    /// the global place), when the folder holding it is there.
    linked: bool,
}

const PLACES: [Place; 7] = [
    Place {
        id: "agents",
        dir: GLOBAL,
        read_by: &["codex", "gemini"],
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

/// A field of a `SKILL.md`'s front matter, folded lines (`>`) joined.
pub(crate) fn front(skill: &Path, key: &str) -> String {
    let text = fs::read_to_string(skill.join("SKILL.md")).unwrap_or_default();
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

/// When its `SKILL.md` last changed, in milliseconds since 1970.
fn updated(skill: &Path) -> Option<u64> {
    let at = fs::metadata(skill.join("SKILL.md")).ok()?.modified().ok()?;
    let since = at.duration_since(std::time::UNIX_EPOCH).ok()?;
    u64::try_from(since.as_millis()).ok()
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

/// The skills found, by name: where each copy is, whether it is global,
/// which agents have it, and how many versions of it there are.
pub(crate) fn listed(user: &Path) -> Value {
    let copies = all_copies(user);
    let magpie = crate::magpie::Magpie::here(user);
    let mut names: Vec<&str> = copies.iter().map(|c| c.name.as_str()).collect();
    names.sort_unstable();
    names.dedup();
    let skills: Vec<Value> = names
        .into_iter()
        .map(|name| {
            let these: Vec<&Copy> = copies.iter().filter(|c| c.name == name).collect();
            let global = these.iter().find(|c| c.place.id == "agents");
            // Versions: copies at one real folder are one; else by content.
            let mut versions: Vec<(PathBuf, Option<u64>)> = Vec::new();
            let version_of = |copy: &Copy, versions: &mut Vec<(PathBuf, Option<u64>)>| {
                if let Some(at) = versions.iter().position(|(real, _)| *real == copy.real) {
                    return at;
                }
                let print = fingerprint(&copy.real);
                if let Some(at) = versions
                    .iter()
                    .position(|(_, other)| print.is_some() && *other == print)
                {
                    return at;
                }
                versions.push((copy.real.clone(), print));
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
                    json!({
                        "place": copy.place.id,
                        "path": copy.path,
                        "shown": shown,
                        "description": description(&copy.real),
                        "updated": updated(&copy.real),
                        "link": copy.link,
                        "version": version_of(copy, &mut versions),
                        "magpie": magpie.has_skill(copy.place.id, &copy.name, &copy.real),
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
            let about = global.copied().unwrap_or(these[0]);
            json!({
                "name": name,
                "description": description(&about.real),
                "updated": updated(&about.real),
                "global": global.is_some(),
                "agents": agents,
                "magpie": listed_copies.iter().any(|c| c["magpie"] == true),
                "copies": listed_copies,
                "versions": versions.len(),
            })
        })
        .collect();
    json!({"skills": skills, "global": user.join(GLOBAL)})
}

/// Whether `link` is a link Aries made to a global skill that is gone.
#[cfg(unix)]
fn dangling_ours(link: &Path, global: &Path) -> bool {
    fs::read_link(link).is_ok_and(|target| target.starts_with(global) && !link.exists())
}

/// Links each global skill into `dir` where nothing of its name is, and
/// takes away links there to global skills that are gone.
#[cfg(unix)]
pub fn link_into(user: &Path, dir: &Path) {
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
        if link.symlink_metadata().is_ok() {
            continue;
        }
        if fs::create_dir_all(dir).is_ok() {
            let _ = std::os::unix::fs::symlink(global.join(&skill.name), &link);
        }
    }
}

#[cfg(not(unix))]
pub fn link_into(_user: &Path, _dir: &Path) {}

/// Links the global skills into the places of the agents that do not read
/// them where they are, for those of them on this Mac.
pub fn sync(user: &Path) {
    for place in PLACES.iter().filter(|place| place.linked) {
        let dir = user.join(place.dir);
        // `~/.claude`, `~/.gemini/config`: the agent is there.
        if dir.parent().is_some_and(Path::is_dir) {
            link_into(user, &dir);
        }
    }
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
    sync(&user);
    if family == "claude" {
        let config = crate::models::kept(settings, "CLAUDE_CONFIG_DIR", ".claude");
        if config.is_dir() {
            link_into(&user, &config.join("skills"));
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
        // Another version, or the same one again where its agent reads the
        // global place too: aside, and a link where one is wanted.
        move_aside(&copy.path, &aside, copy.place.id)?;
        #[cfg(unix)]
        if copy.place.linked {
            std::os::unix::fs::symlink(&target, &copy.path).map_err(|e| e.to_string())?;
        }
    }
    sync(user);
    Ok(())
}

/// Takes every copy of `name` away: links taken out, folders moved aside.
fn remove(user: &Path, aside: &Path, name: &str) -> Result<(), String> {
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
    sync(user);
    Ok(())
}

/// Starts a skill in the global place: its `SKILL.md`, to be written.
fn create(user: &Path, name: &str, about: &str) -> Result<PathBuf, String> {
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
    sync(user);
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
            Some(path) if !path.split('/').any(|part| part == "..") => into.join(path),
            _ => into,
        }
    };
    let skills: Vec<Value> = found_in(&root)
        .into_iter()
        .filter_map(|dir| {
            let name = dir.file_name()?.to_str()?.to_owned();
            usable_name(&name).then(|| {
                let there = all_copies(user).iter().any(|c| c.name == name);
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
        added.push(name.to_owned());
    }
    let _ = fs::remove_dir_all(incoming(home));
    sync(user);
    Ok(added)
}

/// `skills/…` requests: `list`; `share` (`items`, each a `name` and the
/// `path` of the copy to make global); `remove` (`names`); `create`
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
        payload["requestId"] = request["requestId"].clone();
        return Ok(envelope(&format!("{kind}/response"), payload));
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
            sync(user);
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
                remove(user, &aside, name)?;
                crate::skills_market::forget(home, &[name.to_owned()]);
            }
            let mut list = listed(user);
            list["backup"] = json!(aside);
            list
        }
        "skills/create" => {
            let file = create(
                user,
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
        sync(u);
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
