//! Skills to add from the vendors' own collections (Anthropic's, OpenAI's,
//! Google's …) and from skills.sh, the open directory of those people use.
//!
//! A collection is a GitHub repository, fetched at most once a day into
//! `<home>/skills-catalog/<owner>/<repo>` with nothing but its `SKILL.md`
//! files (a partial, sparse clone: seconds, however big the repository); a
//! skill looked at or added has the rest of its folder fetched then. Added,
//! it is copied into `~/.agents/skills` like one from a folder, and where it
//! came from is kept in `<home>/skills-sources.json`.

use crate::skills;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    rc::Rc,
    time::{Duration, SystemTime},
};

/// A vendor's skills: one repository of theirs or a few.
struct Collection {
    id: &'static str,
    label: &'static str,
    repos: &'static [&'static str],
}

const COLLECTIONS: [Collection; 6] = [
    Collection {
        id: "anthropic",
        label: "Anthropic",
        repos: &["anthropics/skills"],
    },
    Collection {
        id: "openai",
        label: "OpenAI",
        repos: &["openai/plugins"],
    },
    Collection {
        id: "google",
        label: "Google",
        repos: &["google/skills", "google-gemini/gemini-skills"],
    },
    Collection {
        id: "microsoft",
        label: "Microsoft",
        repos: &["microsoft/skills"],
    },
    Collection {
        id: "vercel",
        label: "Vercel",
        repos: &["vercel-labs/agent-skills"],
    },
    Collection {
        id: "cloudflare",
        label: "Cloudflare",
        repos: &["cloudflare/skills"],
    },
];

/// Owners whose skills are for their own products: told as official among
/// those found on skills.sh.
const OFFICIAL: [&str; 21] = [
    "anthropics",
    "openai",
    "google",
    "google-gemini",
    "googleworkspace",
    "firebase",
    "microsoft",
    "vercel",
    "vercel-labs",
    "cloudflare",
    "stripe",
    "supabase",
    "huggingface",
    "figma",
    "expo",
    "getsentry",
    "posthog",
    "neondatabase",
    "prisma",
    "remotion-dev",
    "browser-use",
];

/// How long a collection fetched is taken as it is.
const FRESH: Duration = Duration::from_secs(24 * 60 * 60);

const SOURCES: &str = "skills-sources.json";

fn catalog(home: &Path) -> PathBuf {
    home.join("skills-catalog")
}

/// `owner/repo`, as GitHub has them, or nothing.
fn repo_parts(repo: &str) -> Option<(&str, &str)> {
    let (owner, name) = repo.split_once('/')?;
    let fine = |part: &str| {
        !part.is_empty()
            && !part.starts_with('.')
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    (fine(owner) && fine(name)).then_some((owner, name))
}

fn official(repo: &str) -> bool {
    repo_parts(repo).is_some_and(|(owner, _)| {
        OFFICIAL
            .iter()
            .any(|known| known.eq_ignore_ascii_case(owner))
    })
}

thread_local! {
    /// One git at a time in each repository fetched.
    static LOCKS: RefCell<HashMap<String, Rc<tokio::sync::Mutex<()>>>> = RefCell::new(HashMap::new());
}

fn lock_for(repo: &str) -> Rc<tokio::sync::Mutex<()>> {
    LOCKS.with(|locks| {
        locks
            .borrow_mut()
            .entry(repo.to_owned())
            .or_default()
            .clone()
    })
}

/// Runs git in `cwd`: what it printed, or the last line it complained with.
async fn git(args: &[&str], cwd: &Path) -> Result<String, String> {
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
        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned());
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

/// Whether what was fetched at `stamp` is younger than `most` (any age
/// will do with no `most`).
fn young(stamp: &Path, most: Option<Duration>) -> bool {
    let age = fs::metadata(stamp)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|at| SystemTime::now().duration_since(at).ok());
    match (age, most) {
        (None, _) => false,
        (Some(_), None) => true,
        (Some(age), Some(most)) => age < most,
    }
}

/// `repo` fetched with its `SKILL.md` files, from GitHub, unless fetched
/// less than `most` ago.
async fn fetched(home: &Path, repo: &str, most: Option<Duration>) -> Result<PathBuf, String> {
    let (owner, name) = repo_parts(repo).ok_or_else(|| format!("{repo} is not owner/repo"))?;
    let address = format!("https://github.com/{owner}/{name}.git");
    fetched_from(home, repo, &address, most).await
}

async fn fetched_from(
    home: &Path,
    repo: &str,
    address: &str,
    most: Option<Duration>,
) -> Result<PathBuf, String> {
    let lock = lock_for(repo);
    let _one = lock.lock().await;
    let dir = catalog(home).join(repo);
    let stamp = dir.join(".git").join("aries-fetched");
    if young(&stamp, most) {
        return Ok(dir);
    }
    let parent = dir.parent().ok_or("Invalid service home")?.to_owned();
    fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
    // A new copy beside the old, put in its place once whole.
    let new = parent.join(format!(".fetching-{}", crate::state::id()));
    let new_text = new.to_str().ok_or("Invalid service home")?.to_owned();
    let made = async {
        git(
            &[
                "clone",
                "--depth",
                "1",
                "--filter=blob:none",
                "--no-checkout",
                "--",
                address,
                &new_text,
            ],
            &parent,
        )
        .await?;
        git(
            &[
                "sparse-checkout",
                "set",
                "--no-cone",
                "**/SKILL.md",
                "**/.codex-plugin/plugin.json",
            ],
            &new,
        )
        .await?;
        git(&["checkout", "--quiet"], &new).await?;
        fs::write(new.join(".git").join("aries-fetched"), b"").map_err(|e| e.to_string())
    }
    .await;
    if let Err(error) = made {
        let _ = fs::remove_dir_all(&new);
        // The copy there before, if any, rather than nothing.
        return if dir.join(".git").is_dir() {
            Ok(dir)
        } else {
            Err(error)
        };
    }
    let _ = fs::remove_dir_all(&dir);
    fs::rename(&new, &dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// The plugin a skill comes in, in a repository of Codex plugins: its name,
/// and whether it works through one of Codex's app connectors (Gmail,
/// Linear …), which no other agent has. A repository that is one plugin
/// (its manifest at the top) is no plugin of several.
fn plugin_of(root: &Path, skill: &Path) -> Option<(String, bool)> {
    let mut at = skill.parent();
    while let Some(dir) = at {
        if !dir.starts_with(root) || dir == root {
            break;
        }
        let file = dir.join(".codex-plugin").join("plugin.json");
        if let Ok(text) = fs::read_to_string(&file) {
            let manifest: Value = serde_json::from_str(&text).unwrap_or_default();
            let name = manifest["interface"]["displayName"]
                .as_str()
                .or_else(|| manifest["name"].as_str())
                .unwrap_or_default()
                .to_owned();
            let connector = !manifest["apps"].is_null();
            return Some((name, connector));
        }
        at = dir.parent();
    }
    None
}

/// The skills in a fetched repository: a name once (the one nearest the
/// top), a template left out.
fn entries(root: &Path, repo: &str) -> Vec<Value> {
    fn walk(dir: &Path, found: &mut Vec<PathBuf>) {
        if dir.join("SKILL.md").is_file() {
            found.push(dir.to_owned());
            return;
        }
        let mut subs: Vec<_> = fs::read_dir(dir).into_iter().flatten().flatten().collect();
        subs.sort_by_key(|entry| entry.file_name());
        for entry in subs {
            if entry.file_name() == ".git" || entry.file_name() == "node_modules" {
                continue;
            }
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                walk(&entry.path(), found);
            }
        }
    }
    let mut found = Vec::new();
    walk(root, &mut found);
    found.sort_by_key(|dir| dir.components().count());
    let mut seen = HashSet::new();
    let mut out: Vec<Value> = found
        .into_iter()
        .filter_map(|dir| {
            let name = dir.file_name()?.to_str()?.to_owned();
            if !skills::usable_name(&name) || name == "template" || !seen.insert(name.clone()) {
                return None;
            }
            let rel = dir.strip_prefix(root).ok()?.to_str()?.to_owned();
            let mut entry = json!({
                "name": name,
                "description": skills::description(&dir),
                "repo": repo,
                "dir": rel,
            });
            if let Some((plugin, connector)) = plugin_of(root, &dir) {
                entry["plugin"] = json!(plugin);
                entry["connector"] = json!(connector);
            }
            Some(entry)
        })
        .collect();
    out.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    out
}

fn there(user: &Path) -> HashSet<String> {
    skills::all_copies(user)
        .into_iter()
        .map(|c| c.name)
        .collect()
}

fn mark(entries: &mut [Value], have: &HashSet<String>) {
    for entry in entries {
        let name = entry["name"].as_str().unwrap_or_default();
        entry["there"] = json!(have.contains(name));
    }
}

/// Every collection, its skills listed (or what kept them from being).
async fn collections(user: &Path, home: &Path, again: bool) -> Value {
    let jobs = COLLECTIONS
        .iter()
        .flat_map(|c| c.repos.iter().map(move |repo| (c.id, *repo)))
        .map(|(id, repo)| async move {
            let most = if again { Duration::ZERO } else { FRESH };
            (id, repo, fetched(home, repo, Some(most)).await)
        });
    let done = futures_util::future::join_all(jobs).await;
    let have = there(user);
    let sources: Vec<Value> = COLLECTIONS
        .iter()
        .map(|c| {
            let mut skills = Vec::new();
            let mut errors = Vec::new();
            for (id, repo, result) in &done {
                if *id != c.id {
                    continue;
                }
                match result {
                    Ok(dir) => skills.extend(entries(dir, repo)),
                    Err(error) => errors.push(format!("{repo}: {error}")),
                }
            }
            mark(&mut skills, &have);
            json!({
                "id": c.id,
                "label": c.label,
                "repos": c.repos,
                "skills": skills,
                "error": (!errors.is_empty() && skills.is_empty()).then(|| errors.join("; ")),
            })
        })
        .collect();
    json!({ "sources": sources })
}

/// `text` as it goes in a URL's query.
fn encoded(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// The skills a skills.sh search answered with.
fn found(answer: &Value) -> Vec<Value> {
    answer["skills"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|s| {
            let repo = s["source"].as_str()?;
            repo_parts(repo)?;
            let name = s["skillId"].as_str().or_else(|| s["name"].as_str())?;
            skills::usable_name(name).then(|| {
                json!({
                    "name": name,
                    "repo": repo,
                    "installs": s["installs"].as_u64().unwrap_or(0),
                    "official": official(repo),
                    "description": "",
                })
            })
        })
        .collect()
}

async fn search(user: &Path, home: &Path, query: &str) -> Result<Value, String> {
    let query = query.trim();
    if query.chars().count() < 2 {
        return Ok(json!({ "skills": [] }));
    }
    let url = format!("https://skills.sh/api/search?q={}&limit=40", encoded(query));
    let output = tokio::time::timeout(
        Duration::from_secs(20),
        tokio::process::Command::new("curl")
            .args([
                "-sS",
                "--fail",
                "--max-time",
                "15",
                "-H",
                "Accept: application/json",
                &url,
            ])
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "skills.sh did not answer".to_owned())?
    .map_err(|error| format!("curl: {error}"))?;
    if !output.status.success() {
        return Err("Could not reach skills.sh".into());
    }
    let answer: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| "skills.sh answered with something else".to_owned())?;
    let mut skills = found(&answer);
    // What they are for, from the collections fetched here already.
    let mut known: HashMap<String, HashMap<String, String>> = HashMap::new();
    for skill in &mut skills {
        let repo = skill["repo"].as_str().unwrap_or_default().to_owned();
        let dir = catalog(home).join(&repo);
        let about = known.entry(repo.clone()).or_insert_with(|| {
            if !dir.join(".git").is_dir() {
                return HashMap::new();
            }
            entries(&dir, &repo)
                .into_iter()
                .filter_map(|e| {
                    Some((
                        e["name"].as_str()?.to_owned(),
                        e["description"].as_str()?.to_owned(),
                    ))
                })
                .collect()
        });
        if let Some(text) = about.get(skill["name"].as_str().unwrap_or_default()) {
            skill["description"] = json!(text);
        }
    }
    mark(&mut skills, &there(user));
    Ok(json!({ "skills": skills }))
}

/// A skill of `repo`, its whole folder fetched: the repository's folder
/// and the skill's in it.
async fn checked_out(
    home: &Path,
    repo: &str,
    name: &str,
    dir: Option<&str>,
) -> Result<(PathBuf, String), String> {
    let root = fetched(home, repo, None).await?;
    let safe = |rel: &str| !rel.split('/').any(|part| part == ".." || part.is_empty());
    let rel = match dir.filter(|rel| safe(rel) && root.join(rel).join("SKILL.md").is_file()) {
        Some(rel) => rel.to_owned(),
        None => entries(&root, repo)
            .into_iter()
            .find(|e| {
                e["name"] == name
                    || skills::front(&root.join(e["dir"].as_str().unwrap_or_default()), "name")
                        == name
            })
            .and_then(|e| e["dir"].as_str().map(str::to_owned))
            .ok_or_else(|| format!("{name} is not in {repo}"))?,
    };
    let lock = lock_for(repo);
    let _one = lock.lock().await;
    git(&["sparse-checkout", "add", &format!("/{rel}/")], &root).await?;
    Ok((root, rel))
}

/// The files of a skill's folder, by path in it, and their sizes.
fn files(dir: &Path) -> Vec<Value> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<Value>) {
        let mut subs: Vec<_> = fs::read_dir(dir).into_iter().flatten().flatten().collect();
        subs.sort_by_key(|entry| entry.file_name());
        for entry in subs {
            if out.len() >= 300 {
                return;
            }
            let path = entry.path();
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                walk(root, &path, out);
            } else if let Ok(rel) = path.strip_prefix(root) {
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                out.push(json!({ "path": rel, "size": size }));
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, dir, &mut out);
    out
}

async fn preview(
    user: &Path,
    home: &Path,
    repo: &str,
    name: &str,
    dir: Option<&str>,
) -> Result<Value, String> {
    let (root, rel) = checked_out(home, repo, name, dir).await?;
    let path = root.join(&rel);
    let mut body = fs::read_to_string(path.join("SKILL.md")).unwrap_or_default();
    if body.len() > 200_000 {
        let mut cut = 200_000;
        while !body.is_char_boundary(cut) {
            cut -= 1;
        }
        body.truncate(cut);
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(name)
        .to_owned();
    Ok(json!({
        "name": name,
        "description": skills::description(&path),
        "repo": repo,
        "dir": rel,
        "body": body,
        "files": files(&path),
        "there": there(user).contains(&name),
    }))
}

/// Where skills added here came from, by name.
fn sources(home: &Path) -> serde_json::Map<String, Value> {
    fs::read(home.join(SOURCES))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

fn keep_sources(home: &Path, all: &serde_json::Map<String, Value>) {
    let text = serde_json::to_vec_pretty(&Value::Object(all.clone())).unwrap_or_default();
    let _ = crate::state::write(home, SOURCES, &text);
}

/// Skills no longer from where they were said to be (removed, or replaced
/// from elsewhere).
pub fn forget(home: &Path, names: &[String]) {
    let mut all = sources(home);
    if names.iter().any(|name| all.remove(name).is_some()) {
        keep_sources(home, &all);
    }
}

/// A list of skills told where each added here came from.
pub fn annotate(home: &Path, payload: &mut Value) {
    let all = sources(home);
    if all.is_empty() {
        return;
    }
    for skill in payload["skills"].as_array_mut().into_iter().flatten() {
        let name = skill["name"].as_str().unwrap_or_default();
        if let Some(from) = all.get(name) {
            skill["source"] = from.clone();
        }
    }
}

async fn add(
    user: &Path,
    home: &Path,
    repo: &str,
    name: &str,
    dir: Option<&str>,
) -> Result<Value, String> {
    let (root, rel) = checked_out(home, repo, name, dir).await?;
    let commit = git(&["rev-parse", "HEAD"], &root).await.unwrap_or_default();
    let added = skills::install(user, home, &[root.join(&rel)])?;
    let mut all = sources(home);
    let at = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    for name in &added {
        all.insert(
            name.clone(),
            json!({ "repo": repo, "dir": rel, "commit": commit, "added": at }),
        );
    }
    keep_sources(home, &all);
    let mut list = skills::listed(user);
    list["added"] = json!(added);
    annotate(home, &mut list);
    Ok(list)
}

/// `skills/catalog` (`again` to fetch the collections anew), `skills/search`
/// (`query`), `skills/preview` and `skills/add` (`repo`, `name`, `dir`).
pub async fn handle(user: &Path, home: &Path, request: &Value) -> Option<Result<Value, String>> {
    let text = |key: &str| request[key].as_str().unwrap_or_default();
    let dir = request["dir"].as_str();
    Some(match text("type") {
        "skills/catalog" => Ok(collections(user, home, request["again"] == true).await),
        "skills/search" => search(user, home, text("query")).await,
        "skills/preview" => preview(user, home, text("repo"), text("name"), dir).await,
        "skills/add" => add(user, home, text("repo"), text("name"), dir).await,
        _ => return None,
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn skill(dir: &Path, name: &str, about: &str) {
        fs::create_dir_all(dir).unwrap();
        fs::write(
            dir.join("SKILL.md"),
            format!("---\nname: {name}\ndescription: {about}\n---\nBody\n"),
        )
        .unwrap();
    }

    #[test]
    fn a_collection_lists_each_skill_once_and_says_which_need_a_connector() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        skill(&root.join("skills/pdf"), "pdf", "Fill PDF forms");
        skill(
            &root.join("plugins/pdf-kit/skills/pdf"),
            "pdf",
            "The same, deeper",
        );
        skill(&root.join("template"), "template-skill", "Start here");
        skill(
            &root.join("plugins/gmail/skills/triage"),
            "triage",
            "Sort the inbox",
        );
        fs::create_dir_all(root.join("plugins/gmail/.codex-plugin")).unwrap();
        fs::write(
            root.join("plugins/gmail/.codex-plugin/plugin.json"),
            r#"{"name":"gmail","apps":"./.app.json","interface":{"displayName":"Gmail"}}"#,
        )
        .unwrap();
        let listed = entries(root, "acme/skills");
        let names: Vec<&str> = listed.iter().filter_map(|e| e["name"].as_str()).collect();
        assert_eq!(names, ["pdf", "triage"]);
        assert_eq!(listed[0]["dir"], "skills/pdf");
        assert_eq!(listed[0]["description"], "Fill PDF forms");
        assert!(listed[0]["plugin"].is_null());
        assert_eq!(listed[1]["plugin"], "Gmail");
        assert_eq!(listed[1]["connector"], true);
    }

    #[test]
    fn a_search_is_read_and_official_skills_told() {
        let answer = json!({"skills": [
            {"source": "anthropics/skills", "skillId": "pdf", "name": "pdf", "installs": 246637},
            {"source": "someone/tools", "skillId": "pdf-merge", "installs": 12},
            {"source": "not a repo", "skillId": "x"},
            {"source": "a/b", "skillId": "../up"},
        ]});
        let skills = found(&answer);
        assert_eq!(skills.len(), 2);
        assert_eq!(skills[0]["official"], true);
        assert_eq!(skills[0]["installs"], 246637);
        assert_eq!(skills[1]["official"], false);
        assert_eq!(encoded("pdf forms/ü"), "pdf%20forms%2F%C3%BC");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_skill_of_a_collection_is_fetched_whole_when_added_and_where_it_came_from_kept() {
        let base = tempfile::tempdir().unwrap();
        let (user, home, origin) = (
            base.path().join("user"),
            base.path().join("home"),
            base.path().join("origin"),
        );
        fs::create_dir_all(&user).unwrap();
        fs::create_dir_all(&home).unwrap();
        skill(&origin.join("skills/pdf"), "pdf", "Fill PDF forms");
        fs::write(origin.join("skills/pdf/fill.py"), "print(1)\n").unwrap();
        skill(&origin.join("skills/docx"), "docx", "Write Word files");
        fs::write(origin.join("README.md"), "big\n").unwrap();
        for args in [
            &["init", "-q", "-b", "main"][..],
            &["config", "uploadpack.allowFilter", "true"],
            &["config", "uploadpack.allowAnySHA1InWant", "true"],
            &["add", "."],
            &[
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "commit",
                "-qm",
                "skills",
            ],
        ] {
            git(args, &origin).await.unwrap();
        }
        let address = format!("file://{}", origin.display());
        let root = fetched_from(&home, "acme/skills", &address, None)
            .await
            .unwrap();
        // Only what lists them, till one is looked at.
        assert!(root.join("skills/pdf/SKILL.md").is_file());
        assert!(!root.join("skills/pdf/fill.py").exists());
        assert!(!root.join("README.md").exists());
        let names: Vec<String> = entries(&root, "acme/skills")
            .iter()
            .filter_map(|e| e["name"].as_str().map(str::to_owned))
            .collect();
        assert_eq!(names, ["docx", "pdf"]);

        let seen = preview(&user, &home, "acme/skills", "pdf", None)
            .await
            .unwrap();
        assert!(seen["body"].as_str().unwrap().contains("Fill PDF forms"));
        let files: Vec<&str> = seen["files"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|f| f["path"].as_str())
            .collect();
        assert_eq!(files, ["SKILL.md", "fill.py"]);

        let list = add(&user, &home, "acme/skills", "pdf", Some("skills/pdf"))
            .await
            .unwrap();
        assert_eq!(list["added"], json!(["pdf"]));
        assert!(user.join(".agents/skills/pdf/fill.py").is_file());
        let pdf = list["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == "pdf")
            .unwrap();
        assert_eq!(pdf["source"]["repo"], "acme/skills");
        assert_eq!(pdf["source"]["commit"].as_str().unwrap().len(), 40);

        forget(&home, &["pdf".to_owned()]);
        let mut again = skills::listed(&user);
        annotate(&home, &mut again);
        assert!(again["skills"][0]["source"].is_null());
        // One not there is said to be not there.
        assert!(
            preview(&user, &home, "acme/skills", "nope", None)
                .await
                .is_err()
        );
    }
}
