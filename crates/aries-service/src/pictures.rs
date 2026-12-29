use base64::Engine;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    env,
    ffi::OsStr,
    fs, io,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, AtomicUsize, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_BYTES: u64 = 256 * 1024 * 1024;
const MAX_FILES: usize = 1000;
const PRUNE_EVERY_WRITES: usize = 20;
const PRUNE_INTERVAL_SECS: u64 = 30;

static WRITES_SINCE_PRUNE: AtomicUsize = AtomicUsize::new(0);
static LAST_PRUNE_SECS: AtomicU64 = AtomicU64::new(0);

pub fn named(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

fn extension(mime: &str) -> &'static str {
    match mime {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/heic" => "heic",
        "image/heif" => "heif",
        _ => "png",
    }
}

fn mime(extension: &str) -> &'static str {
    match extension {
        "jpg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "heic" => "image/heic",
        "heif" => "image/heif",
        _ => "image/png",
    }
}

fn name_of(image: &Value, index: usize, extension: &str) -> String {
    let name = image["name"]
        .as_str()
        .unwrap_or_default()
        .replace(['[', ']', '\n', '\r'], " ")
        .trim()
        .to_owned();
    if name.is_empty() {
        format!("image-{}.{extension}", index + 1)
    } else {
        name
    }
}

pub(crate) fn parse_data_url(url: &str) -> Option<Value> {
    let rest = url.strip_prefix("data:")?;
    let (mime, data) = rest.split_once(";base64,")?;
    if !mime.starts_with("image/") || data.is_empty() {
        return None;
    }
    Some(json!({
        "mimeType": mime,
        "data": data,
    }))
}

pub fn to_data_urls(pictures: &[Value]) -> Vec<String> {
    pictures
        .iter()
        .filter_map(|picture| {
            let mime = picture["mimeType"].as_str().filter(|s| !s.is_empty())?;
            let data = picture["data"].as_str().filter(|s| !s.is_empty())?;
            Some(format!("data:{mime};base64,{data}"))
        })
        .collect()
}

pub fn keep(home: &Path, agent: &str, message: &str, images: &[Value]) -> Vec<String> {
    if images.is_empty() || !named(agent) || !named(message) {
        return Vec::new();
    }
    let dir = home.join("pictures").join(agent);
    if fs::create_dir_all(&dir).is_err() {
        return Vec::new();
    }
    let mut names = Vec::new();
    for image in images {
        let Some(bytes) = image["data"]
            .as_str()
            .and_then(|data| base64::engine::general_purpose::STANDARD.decode(data).ok())
        else {
            continue;
        };
        let extension = extension(image["mimeType"].as_str().unwrap_or_default());
        let index = names.len();
        if fs::write(dir.join(format!("{message}-{index}.{extension}")), bytes).is_ok() {
            names.push(name_of(image, index, extension));
        }
    }
    if !names.is_empty() {
        maybe_prune(home, names.len());
    }
    names
}

fn maybe_prune(home: &Path, written: usize) {
    let writes = WRITES_SINCE_PRUNE.fetch_add(written, Ordering::Relaxed) + written;
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let last = LAST_PRUNE_SECS.load(Ordering::Relaxed);
    if writes < PRUNE_EVERY_WRITES
        && last > 0
        && now_secs.saturating_sub(last) < PRUNE_INTERVAL_SECS
    {
        return;
    }
    WRITES_SINCE_PRUNE.store(0, Ordering::Relaxed);
    LAST_PRUNE_SECS.store(now_secs, Ordering::Relaxed);
    prune(home, MAX_BYTES, MAX_FILES);
}

pub fn prune(home: &Path, max_bytes: u64, max_files: usize) -> usize {
    let root = home.join("pictures");
    let Ok(agents) = fs::read_dir(&root) else {
        return 0;
    };
    let mut files: Vec<(SystemTime, PathBuf, u64)> = Vec::new();
    let mut total_bytes = 0u64;
    for agent_entry in agents.flatten() {
        let Ok(kind) = agent_entry.file_type() else {
            continue;
        };
        if !kind.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(agent_entry.path()) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(file_kind) = entry.file_type() else {
                continue;
            };
            if !file_kind.is_file() {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let size = meta.len();
            let modified = meta.modified().unwrap_or(UNIX_EPOCH);
            total_bytes = total_bytes.saturating_add(size);
            files.push((modified, entry.path(), size));
        }
    }
    if total_bytes <= max_bytes && files.len() <= max_files {
        return 0;
    }
    files.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut remaining = files.len();
    let mut removed = 0usize;
    let mut touched_dirs: HashSet<PathBuf> = HashSet::new();
    for (_, path, size) in files {
        if total_bytes <= max_bytes && remaining <= max_files {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            total_bytes = total_bytes.saturating_sub(size);
            remaining -= 1;
            removed += 1;
            if let Some(parent) = path.parent() {
                touched_dirs.insert(parent.to_path_buf());
            }
        }
    }
    for dir in touched_dirs {
        let _ = fs::remove_dir(dir);
    }
    removed
}

pub fn remove(home: &Path, agent: &str) -> io::Result<()> {
    if !named(agent) {
        return Ok(());
    }
    remove_if_exists(&home.join("pictures").join(agent))
}

pub fn kept(home: &Path, agent: &str, message: &str) -> Vec<Value> {
    if !named(agent) || !named(message) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(home.join("pictures").join(agent)) else {
        return Vec::new();
    };
    let prefix = format!("{message}-");
    let mut found: Vec<(usize, String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            if !entry.file_type().ok()?.is_file() {
                return None;
            }
            let name = entry.file_name().into_string().ok()?;
            let (index, extension) = name.strip_prefix(&prefix)?.split_once('.')?;
            Some((index.parse().ok()?, extension.to_owned(), entry.path()))
        })
        .collect();
    found.sort_by_key(|(index, ..)| *index);
    found
        .into_iter()
        .filter_map(|(_, extension, path)| {
            let bytes = fs::read(path).ok()?;
            Some(json!({
                "mimeType": mime(&extension),
                "data": base64::engine::general_purpose::STANDARD.encode(bytes),
            }))
        })
        .collect()
}

pub fn find_across_agents(
    home: &Path,
    preferred_agents: &[String],
    all_agents: &[String],
    message: &str,
) -> Vec<Value> {
    if !named(message) {
        return Vec::new();
    }
    let mut seen: HashSet<&str> = HashSet::new();
    for agent in preferred_agents.iter().chain(all_agents.iter()) {
        if !seen.insert(agent.as_str()) {
            continue;
        }
        let found = kept(home, agent, message);
        if !found.is_empty() {
            return found;
        }
    }
    Vec::new()
}

fn env_data_dir() -> Option<PathBuf> {
    env::var_os("ARIES_DATA_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn is_secondary_space(home: &Path) -> bool {
    home.parent().and_then(Path::file_name) == Some(OsStr::new("spaces"))
}

fn legacy_sent_dir_with_env(home: &Path, data_dir: Option<&Path>) -> Option<PathBuf> {
    if home.file_name() == Some(OsStr::new("service")) {
        return home.parent().map(|parent| parent.join("sent-pictures"));
    }
    if is_secondary_space(home) {
        return home
            .parent()
            .and_then(Path::parent)
            .map(|parent| parent.join("sent-pictures"));
    }
    if let Some(dir) = data_dir.filter(|dir| !dir.as_os_str().is_empty() && home.starts_with(dir)) {
        return Some(dir.join("sent-pictures"));
    }
    None
}

fn legacy_sent_dir(home: &Path) -> Option<PathBuf> {
    let data_dir = env_data_dir();
    legacy_sent_dir_with_env(home, data_dir.as_deref())
}

fn is_primary_legacy_owner_with_env(home: &Path, data_dir: Option<&Path>) -> bool {
    if is_secondary_space(home) {
        return false;
    }
    home.file_name() == Some(OsStr::new("service"))
        || data_dir.is_some_and(|dir| !dir.as_os_str().is_empty() && home.starts_with(dir))
}

fn is_primary_legacy_owner(home: &Path) -> bool {
    let data_dir = env_data_dir();
    is_primary_legacy_owner_with_env(home, data_dir.as_deref())
}

fn id_key(id: &str) -> String {
    id.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(80)
        .collect()
}

fn text_key(text: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.trim().as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("t-{hash:016x}")
}

fn read_legacy_key(dir: &Path, key: &str, depth: usize) -> Option<Vec<Value>> {
    if key.is_empty() {
        return None;
    }
    let path = dir.join(format!("{key}.json"));
    if !fs::symlink_metadata(&path)
        .ok()
        .is_some_and(|meta| meta.file_type().is_file())
    {
        return None;
    }
    let raw = fs::read_to_string(&path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    match parsed {
        Value::Array(items) => {
            let pictures: Vec<Value> = items
                .iter()
                .filter_map(Value::as_str)
                .filter_map(parse_data_url)
                .collect();
            Some(pictures)
        }
        Value::Object(map) if depth < 2 => {
            let last = map
                .get("see")?
                .as_array()?
                .iter()
                .filter_map(Value::as_str)
                .map(id_key)
                .rfind(|id| !id.is_empty())?;
            read_legacy_key(dir, &last, depth + 1)
        }
        _ => None,
    }
}

pub fn legacy_kept(home: &Path, message: &str, text: &str) -> Vec<Value> {
    let Some(dir) = legacy_sent_dir(home) else {
        return Vec::new();
    };
    let key = id_key(message);
    if let Some(found) = read_legacy_key(&dir, &key, 0)
        && !found.is_empty()
    {
        return found;
    }
    if text.trim().is_empty() {
        return Vec::new();
    }
    read_legacy_key(&dir, &text_key(text), 0).unwrap_or_default()
}

fn dir_stats(dir: &Path, depth: usize) -> (usize, u64) {
    let Ok(entries) = fs::read_dir(dir) else {
        return (0, 0);
    };
    let mut count = 0usize;
    let mut bytes = 0u64;
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_file() {
            if let Ok(meta) = entry.metadata() {
                count += 1;
                bytes = bytes.saturating_add(meta.len());
            }
        } else if kind.is_dir() && depth > 0 {
            let (sub_count, sub_bytes) = dir_stats(&entry.path(), depth - 1);
            count += sub_count;
            bytes = bytes.saturating_add(sub_bytes);
        }
    }
    (count, bytes)
}

pub fn storage(home: &Path) -> (usize, u64) {
    let (mut count, mut bytes) = dir_stats(&home.join("pictures"), 1);
    if is_primary_legacy_owner(home)
        && let Some(legacy_dir) = legacy_sent_dir(home)
    {
        let (legacy_count, legacy_bytes) = dir_stats(&legacy_dir, 1);
        count += legacy_count;
        bytes = bytes.saturating_add(legacy_bytes);
    }
    (count, bytes)
}

fn remove_if_exists(path: &Path) -> io::Result<()> {
    match fs::remove_dir_all(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        done => done,
    }
}

pub fn clear(home: &Path) -> io::Result<()> {
    remove_if_exists(&home.join("pictures"))?;
    if is_primary_legacy_owner(home)
        && let Some(legacy_dir) = legacy_sent_dir(home)
    {
        remove_if_exists(&legacy_dir)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
