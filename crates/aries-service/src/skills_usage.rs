//! How much each skill is used, read from what the agents keep of their
//! conversations: Claude Code's transcripts (`~/.claude/projects`), Codex's
//! (`~/.codex/sessions`) and, for the other agents, the timelines Aries keeps
//! of those it runs. A use is a call of Claude's `Skill` tool, or a tool call
//! reading a skill's `SKILL.md`; the list of skills an agent is given at its
//! start is not one.
//!
//! What each file held is kept in `skills-usage.json` by its size and time,
//! so a file is read again only when it changed.

use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

const CACHE: &str = "skills-usage.json";

/// One use: the skill's name, when (ms since 1970), by which agent, the
/// tool call's id (the same call seen twice is one use).
type Hit = (String, u64, String, String);

/// The skill names a text names the `SKILL.md` of (`…/<name>/SKILL.md`).
fn skill_md_names(text: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut rest = text;
    while let Some(at) = rest.find("/SKILL.md") {
        let before = &rest[..at];
        let start = before
            .rfind(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':')))
            .map_or(0, |i| i + 1);
        let name = &before[start..];
        let whole = before[..start].ends_with('/');
        if whole && crate::skills::usable_name(name) && !names.iter().any(|n| n == name) {
            names.push(name.to_owned());
        }
        rest = &rest[at + "/SKILL.md".len()..];
    }
    names
}

/// The skills a shell command reads: one that prints a file (`cat`, `sed`
/// …), not one that lists or searches them.
fn read_by_command(command: &str) -> Vec<String> {
    let reads = ["cat ", "sed ", "head ", "less ", "bat ", "nl ", "awk "]
        .iter()
        .any(|verb| command.contains(verb));
    let lists = command.contains('*') || command.contains("find ") || command.contains("ls ");
    if reads && !lists {
        skill_md_names(command)
    } else {
        Vec::new()
    }
}

fn millis(at: &str) -> Option<u64> {
    let at = chrono::DateTime::parse_from_rfc3339(at).ok()?;
    u64::try_from(at.timestamp_millis()).ok()
}

fn parse_claude_line(line: &str, hits: &mut Vec<Hit>) {
    if !line.contains("\"tool_use\"") || !(line.contains("\"Skill\"") || line.contains("SKILL.md"))
    {
        return;
    }
    let Ok(entry) = serde_json::from_str::<Value>(line) else {
        return;
    };
    let at = entry["timestamp"].as_str().and_then(millis).unwrap_or(0);
    for part in entry["message"]["content"].as_array().into_iter().flatten() {
        if part["type"] != "tool_use" {
            continue;
        }
        let id = part["id"].as_str().unwrap_or_default().to_owned();
        let names = if part["name"] == "Skill" {
            part["input"]["skill"]
                .as_str()
                .map(|s| vec![s.to_owned()])
                .unwrap_or_default()
        } else {
            skill_md_names(&part["input"].to_string())
        };
        for name in names {
            hits.push((name, at, "claude".into(), id.clone()));
        }
    }
}

fn parse_codex_line(line: &str, hits: &mut Vec<Hit>) {
    if !line.contains("SKILL.md") || !line.contains("call\"") {
        return;
    }
    let Ok(entry) = serde_json::from_str::<Value>(line) else {
        return;
    };
    let payload = &entry["payload"];
    if !matches!(
        payload["type"].as_str(),
        Some("function_call" | "custom_tool_call")
    ) {
        return;
    }
    let at = entry["timestamp"].as_str().and_then(millis).unwrap_or(0);
    let id = payload["call_id"].as_str().unwrap_or_default().to_owned();
    let said = format!("{}{}", payload["arguments"], payload["input"]);
    for name in read_by_command(&said) {
        hits.push((name, at, "codex".into(), id.clone()));
    }
}

fn parse_timeline_line(line: &str, family: &str, at: &mut u64, hits: &mut Vec<Hit>) {
    let quick = line.contains("SKILL.md") || line.contains("\"Skill\"");
    if !quick && !line.contains("\"at\"") {
        return;
    }
    let Ok(entry) = serde_json::from_str::<Value>(line) else {
        return;
    };
    let item = &entry["i"];
    if let Some(when) = item["at"].as_str().and_then(millis) {
        *at = when;
    }
    if !quick || item["type"] != "tool_call" {
        return;
    }
    let id = item["callId"].as_str().unwrap_or_default().to_owned();
    let detail = &item["detail"];
    let names = if item["name"] == "Skill" {
        detail["input"]["skill"]
            .as_str()
            .map(|s| vec![s.to_owned()])
            .unwrap_or_default()
    } else {
        match detail["type"].as_str() {
            Some("read") => skill_md_names(detail["filePath"].as_str().unwrap_or_default()),
            Some("shell") => read_by_command(detail["command"].as_str().unwrap_or_default()),
            _ => Vec::new(),
        }
    };
    for name in names {
        hits.push((name, *at, family.to_owned(), id.clone()));
    }
}

#[cfg(test)]
fn claude_hits(text: &str) -> Vec<Hit> {
    let mut hits = Vec::new();
    for line in text.lines() {
        parse_claude_line(line, &mut hits);
    }
    hits
}

#[cfg(test)]
fn codex_hits(text: &str) -> Vec<Hit> {
    let mut hits = Vec::new();
    for line in text.lines() {
        parse_codex_line(line, &mut hits);
    }
    hits
}

#[cfg(test)]
fn timeline_hits(text: &str, family: &str) -> Vec<Hit> {
    if !text.contains("SKILL.md") && !text.contains("\"Skill\"") {
        return Vec::new();
    }
    let mut hits = Vec::new();
    let mut at = 0;
    for line in text.lines() {
        parse_timeline_line(line, family, &mut at, &mut hits);
    }
    hits
}

#[derive(serde::Deserialize)]
struct TimelineItemAt {
    #[serde(default)]
    at: Option<String>,
}

#[derive(serde::Deserialize)]
struct TimelineLineAt {
    #[serde(default)]
    i: Option<TimelineItemAt>,
}

fn timeline_at(line: &str) -> Option<u64> {
    let parsed: TimelineLineAt = serde_json::from_str(line).ok()?;
    parsed.i?.at.as_deref().and_then(millis)
}

fn scan_file(path: &Path, kind: &str) -> (Vec<Hit>, Option<u64>) {
    let Ok(file) = fs::File::open(path) else {
        return (Vec::new(), None);
    };
    let mut reader = BufReader::new(file);
    let mut buf = Vec::new();
    let mut hits = Vec::new();
    let mut first = None;
    let mut line_no = 0usize;
    let mut at = 0u64;
    let timeline_family = kind.strip_prefix("aries:");
    loop {
        buf.clear();
        let Ok(n) = reader.read_until(b'\n', &mut buf) else {
            break;
        };
        if n == 0 {
            break;
        }
        let line_cow = String::from_utf8_lossy(&buf);
        let line = line_cow.trim_end_matches(['\r', '\n']);
        if line_no < 20 && first.is_none() {
            if let Ok(entry) = serde_json::from_str::<Value>(line) {
                first = entry["timestamp"]
                    .as_str()
                    .or(entry["i"]["at"].as_str())
                    .and_then(millis);
            }
        }
        line_no += 1;
        match timeline_family {
            None if kind == "claude" => parse_claude_line(line, &mut hits),
            None => parse_codex_line(line, &mut hits),
            Some(family) => {
                if line.contains("SKILL.md") || line.contains("\"Skill\"") {
                    parse_timeline_line(line, family, &mut at, &mut hits);
                } else if line.contains("\"at\"")
                    && let Some(when) = timeline_at(line)
                {
                    at = when;
                }
            }
        }
    }
    (hits, first)
}

fn index_codex_filename(name: &str, set: &mut HashSet<String>) {
    let stem = name.strip_suffix(".jsonl").unwrap_or(name);
    if stem.is_empty() {
        return;
    }
    set.insert(stem.to_owned());
    for (idx, ch) in stem.char_indices() {
        if matches!(ch, '-' | '_') {
            let suffix = &stem[idx + 1..];
            if !suffix.is_empty() {
                set.insert(suffix.to_owned());
            }
        }
    }
}

fn jsonl_under(dir: &Path, found: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => jsonl_under(&path, found),
            Ok(kind) if kind.is_file() && path.extension().is_some_and(|e| e == "jsonl") => {
                found.push(path)
            }
            _ => {}
        }
    }
}

/// The families of the agents Aries ran, by id, and the id each has in
/// its agent's own records.
fn families(home: &Path) -> HashMap<String, (String, String)> {
    let state: Value = fs::read(home.join("state.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    state["agents"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(id, agent)| {
            let own = agent["persistence"]["sessionId"]
                .as_str()
                .unwrap_or_default();
            Some((
                id.clone(),
                (agent["provider"].as_str()?.to_owned(), own.to_owned()),
            ))
        })
        .collect()
}

/// Each skill's uses: how many, the last, by agent; and since when the
/// conversations read go back.
pub fn usage(user: &Path, home: &Path) -> Value {
    let mut cache: Value = fs::read(home.join(CACHE))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let old = cache["files"].as_object().cloned().unwrap_or_default();
    let mut files = serde_json::Map::new();
    let family_of = families(home);
    let mut sources: Vec<(PathBuf, String)> = Vec::new();
    let mut found = Vec::new();
    jsonl_under(&user.join(".claude/projects"), &mut found);
    sources.extend(found.drain(..).map(|p| (p, "claude".to_owned())));
    jsonl_under(&user.join(".codex/sessions"), &mut found);
    let mut codex_own_ids: HashSet<String> = HashSet::new();
    for path in &found {
        if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
            index_codex_filename(name, &mut codex_own_ids);
        }
    }
    sources.extend(found.drain(..).map(|p| (p, "codex".to_owned())));
    jsonl_under(&home.join("timelines"), &mut found);
    for path in found {
        let id = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        let Some((family, own)) = family_of.get(id) else {
            continue;
        };
        if family == "codex" && !own.is_empty() && codex_own_ids.contains(own.as_str()) {
            continue;
        }
        sources.push((path.clone(), format!("aries:{family}")));
    }
    let mut since: Option<u64> = None;
    let mut all: Vec<Hit> = Vec::new();
    let mut cache_changed = false;
    for (path, kind) in sources {
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(0));
        let key = path.to_string_lossy().into_owned();
        let kept = old
            .get(&key)
            .filter(|kept| kept["size"] == meta.len() && kept["modified"] == modified);
        let (hits, first) = if let Some(kept) = kept {
            let hits: Vec<Hit> = serde_json::from_value(kept["hits"].clone()).unwrap_or_default();
            files.insert(key, kept.clone());
            (hits, kept["first"].as_u64())
        } else {
            cache_changed = true;
            let (hits, first) = scan_file(&path, &kind);
            files.insert(
                key,
                json!({"size": meta.len(), "modified": modified, "first": first, "hits": hits}),
            );
            (hits, first)
        };
        if let Some(first) = first.filter(|f| *f > 0) {
            since = Some(since.map_or(first, |s| s.min(first)));
        }
        all.extend(hits);
    }
    if cache_changed || files.len() != old.len() {
        cache["files"] = Value::Object(files);
        if let Ok(bytes) = serde_json::to_vec(&cache) {
            let _ = crate::state::write(home, CACHE, &bytes);
        }
    }
    // Each call once: Claude's are in its transcript and in Aries' timeline.
    let mut seen = HashSet::new();
    let mut by_name: BTreeMap<String, (u64, u64, BTreeMap<String, u64>)> = BTreeMap::new();
    for (name, at, agent, id) in all {
        if !id.is_empty() && !seen.insert((id, name.clone())) {
            continue;
        }
        let entry = by_name.entry(name).or_default();
        entry.0 += 1;
        entry.1 = entry.1.max(at);
        *entry.2.entry(agent).or_default() += 1;
    }
    let usage: serde_json::Map<String, Value> = by_name
        .into_iter()
        .map(|(name, (uses, last, agents))| {
            (
                name,
                json!({"uses": uses, "last": (last > 0).then_some(last), "agents": agents}),
            )
        })
        .collect();
    json!({"usage": usage, "since": since})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_use_is_a_skill_call_or_a_read_not_the_list_given_at_the_start() {
        let claude = [
            r#"{"timestamp":"2026-12-01T10:00:00Z","message":{"content":[{"type":"tool_use","id":"toolu_1","name":"Skill","input":{"skill":"lark-mail"}}]}}"#,
            r#"{"timestamp":"2026-12-02T10:00:00Z","message":{"content":[{"type":"tool_use","id":"toolu_2","name":"Read","input":{"file_path":"/Users/x/.claude/skills/issue/SKILL.md"}}]}}"#,
            r#"{"timestamp":"2026-12-02T10:00:00Z","message":{"content":[{"type":"tool_result","content":"see ~/.claude/skills/other/SKILL.md"}]}}"#,
        ]
        .join("\n");
        let hits = claude_hits(&claude);
        let names: Vec<&str> = hits.iter().map(|h| h.0.as_str()).collect();
        assert_eq!(names, ["lark-mail", "issue"]);
        let codex = [
            r#"{"timestamp":"2026-12-03T10:00:00Z","type":"response_item","payload":{"type":"message","content":[{"text":"- volc-tts: (file: /u/.agents/skills/volc-tts/SKILL.md)"}]}}"#,
            r#"{"timestamp":"2026-12-03T10:00:01Z","type":"response_item","payload":{"type":"function_call","call_id":"call_1","name":"exec_command","arguments":"{\"cmd\":\"sed -n '1,200p' /u/.agents/skills/issue/SKILL.md\"}"}}"#,
        ]
        .join("\n");
        let hits = codex_hits(&codex);
        assert_eq!(hits.len(), 1);
        assert_eq!((hits[0].0.as_str(), hits[0].2.as_str()), ("issue", "codex"));
        let timeline = [
            r#"{"e":1,"i":{"at":"2026-12-04T10:00:00Z","type":"user_message","text":"hi"}}"#,
            r#"{"e":2,"i":{"callId":"c1","detail":{"command":"cat /u/.agents/skills/chronicle/SKILL.md","type":"shell"},"name":"shell","status":"running","type":"tool_call"}}"#,
            r#"{"e":3,"i":{"callId":"c1","detail":{"command":"cat /u/.agents/skills/chronicle/SKILL.md","type":"shell"},"name":"shell","status":"completed","type":"tool_call"}}"#,
        ]
        .join("\n");
        assert!(read_by_command("ls ~/.agents/skills/*/SKILL.md").is_empty());
        assert!(read_by_command("find ~ -name SKILL.md").is_empty());
        assert_eq!(
            skill_md_names("x/{a,b}code-film/SKILL.md |write/SKILL.md"),
            Vec::<String>::new()
        );
        let hits = timeline_hits(&timeline, "antigravity");
        assert_eq!(hits.len(), 2, "the same call twice, counted once later");
        assert_eq!(hits[0].1, millis("2026-12-04T10:00:00Z").unwrap());
    }

    #[test]
    fn uses_are_counted_once_and_files_read_again_only_when_changed() {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let (u, h) = (user.path(), home.path());
        let project = u.join(".claude/projects/p");
        fs::create_dir_all(&project).unwrap();
        let line = |id: &str, at: &str| {
            format!(
                r#"{{"timestamp":"{at}","message":{{"content":[{{"type":"tool_use","id":"{id}","name":"Skill","input":{{"skill":"issue"}}}}]}}}}"#
            )
        };
        fs::write(
            project.join("a.jsonl"),
            [
                line("t1", "2026-12-01T00:00:00Z"),
                line("t2", "2026-12-05T00:00:00Z"),
            ]
            .join("\n"),
        )
        .unwrap();
        // Aries' timeline of the same Claude run: the same call.
        fs::create_dir_all(h.join("timelines")).unwrap();
        fs::write(
            h.join("state.json"),
            r#"{"agents":{"x":{"provider":"claude"}}}"#,
        )
        .unwrap();
        fs::write(
            h.join("timelines/x.jsonl"),
            r#"{"e":1,"i":{"callId":"t2","detail":{"input":{"skill":"issue"}},"name":"Skill","type":"tool_call"}}"#,
        )
        .unwrap();
        let first = usage(u, h);
        assert_eq!(first["usage"]["issue"]["uses"], 2);
        assert_eq!(
            first["usage"]["issue"]["last"],
            millis("2026-12-05T00:00:00Z").unwrap()
        );
        assert_eq!(first["since"], millis("2026-12-01T00:00:00Z").unwrap());
        // From what was kept.
        assert_eq!(usage(u, h)["usage"], first["usage"]);
    }

    #[test]
    fn scan_file_ignores_stray_at_in_tool_output() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent.jsonl");
        let expected = millis("2026-12-04T10:00:00Z").unwrap();
        let content = [
            r#"{"s":1,"e":1,"i":{"at":"2026-12-04T10:00:00Z","type":"user_message","text":"go"}}"#,
            r#"{"s":2,"e":2,"i":{"type":"tool_call","detail":{"type":"shell","output":"{\"at\": 123}"}}}"#,
            r#"{"s":3,"e":3,"i":{"at":"not-a-timestamp","type":"assistant_message","text":"ok"}}"#,
            r#"{"s":4,"e":4,"i":{"callId":"c1","detail":{"input":{"skill":"issue"}},"name":"Skill","type":"tool_call"}}"#,
        ]
        .join("\n");
        fs::write(&path, content).unwrap();
        let (hits, first) = scan_file(&path, "aries:antigravity");
        assert_eq!(first, Some(expected));
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].0, "issue");
        assert_eq!(hits[0].1, expected);
    }
}
