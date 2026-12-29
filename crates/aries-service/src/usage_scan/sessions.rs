use super::{
    caps::mtime_ms,
    engine::{FileState, SeenKeys, month_cost_states},
    model::{Price, Spend, local_offset},
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    ffi::OsStr,
    fs,
    path::{Path, PathBuf},
};

fn is_uuid_bytes(b: &[u8]) -> bool {
    if b.len() != 36 {
        return false;
    }
    for (i, &c) in b.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if c != b'-' {
                return false;
            }
        } else if !c.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

pub(crate) fn find_uuid(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    if bytes.len() < 36 {
        return None;
    }
    for i in 0..=bytes.len() - 36 {
        if is_uuid_bytes(&bytes[i..i + 36]) {
            return Some(text[i..i + 36].to_ascii_lowercase());
        }
    }
    None
}

#[derive(Default)]
pub(crate) struct SessionCache {
    agent_files: HashMap<PathBuf, (u64, u64, Option<String>)>,
    state_files: HashMap<PathBuf, (u64, u64, Vec<String>)>,
}

struct SessionFileIndex {
    by_stem: HashMap<String, Vec<PathBuf>>,
    by_uuid: HashMap<String, Vec<PathBuf>>,
    all: Vec<(String, PathBuf)>,
}

impl SessionCache {
    fn session_ids(&mut self, space_home: &Path) -> Vec<String> {
        let mut out = HashSet::new();
        let mut seen_paths = HashSet::new();
        let agents_root = space_home.join("agents");
        let mut stack = vec![agents_root.clone()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                let path = entry.path();
                if kind.is_dir() {
                    stack.push(path);
                } else if entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.ends_with(".json"))
                {
                    let Ok(meta) = fs::metadata(&path) else {
                        continue;
                    };
                    if !meta.is_file() {
                        continue;
                    }
                    let stamp = (mtime_ms(&meta), meta.len());
                    seen_paths.insert(path.clone());
                    if let Some((ms, len, id)) = self.agent_files.get(&path)
                        && *ms == stamp.0
                        && *len == stamp.1
                    {
                        if let Some(id) = id {
                            out.insert(id.clone());
                        }
                        continue;
                    }
                    let session_id = fs::read(&path)
                        .ok()
                        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                        .and_then(|v| {
                            v.pointer("/persistence/sessionId")
                                .and_then(Value::as_str)
                                .filter(|s| s.len() >= 8)
                                .map(str::to_owned)
                        });
                    if let Some(ref id) = session_id {
                        out.insert(id.clone());
                    }
                    self.agent_files
                        .insert(path, (stamp.0, stamp.1, session_id));
                }
            }
        }
        self.agent_files
            .retain(|path, _| !path.starts_with(&agents_root) || seen_paths.contains(path));

        let state_path = space_home.join("state.json");
        if let Ok(meta) = fs::metadata(&state_path)
            && meta.is_file()
        {
            let stamp = (mtime_ms(&meta), meta.len());
            if let Some((ms, len, ids)) = self.state_files.get(&state_path)
                && *ms == stamp.0
                && *len == stamp.1
            {
                out.extend(ids.iter().cloned());
            } else {
                let ids: Vec<String> = fs::read(&state_path)
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                    .and_then(|v| v.get("agents")?.as_object().cloned())
                    .map(|agents| {
                        agents
                            .values()
                            .filter_map(|agent| {
                                agent
                                    .pointer("/persistence/sessionId")
                                    .and_then(Value::as_str)
                                    .filter(|s| s.len() >= 8)
                                    .map(str::to_owned)
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                out.extend(ids.iter().cloned());
                self.state_files.insert(state_path, (stamp.0, stamp.1, ids));
            }
        } else {
            self.state_files.remove(&state_path);
        }
        out.into_iter().collect()
    }

    pub(crate) fn measure_caps(
        &mut self,
        cache: &HashMap<PathBuf, FileState>,
        seen_keys: &SeenKeys,
        caps: &BTreeMap<String, f64>,
        now: i64,
        live: Option<&HashMap<String, Price>>,
    ) -> BTreeMap<String, Spend> {
        if caps.is_empty() {
            return BTreeMap::new();
        }
        let index = build_session_file_index(cache);
        let mut next = BTreeMap::new();
        for (space_home, cap) in caps {
            let ids = self.session_ids(Path::new(space_home));
            let mut matched_ids = HashSet::new();
            let mut matched: Vec<&FileState> = Vec::new();
            let mut push_path = |path: &PathBuf| {
                if let Some(fstate) = cache.get(path)
                    && matched_ids.insert(fstate.id)
                {
                    matched.push(fstate);
                }
            };
            for id in ids {
                let exact = index.by_stem.get(&id);
                let uuid = index.by_uuid.get(&id.to_ascii_lowercase());
                if let Some(paths) = exact {
                    for path in paths {
                        push_path(path);
                    }
                }
                if let Some(paths) = uuid {
                    for path in paths {
                        push_path(path);
                    }
                }
                if exact.is_none() && uuid.is_none() && find_uuid(&id).is_none() {
                    for (name, path) in &index.all {
                        if name.contains(&id) {
                            push_path(path);
                        }
                    }
                }
            }
            let spent = if matched.is_empty() {
                0.0
            } else {
                month_cost_states(&matched, now, &local_offset, Some(seen_keys), live)
            };
            next.insert(space_home.clone(), Spend { spent, cap: *cap });
        }
        next
    }
}

fn build_session_file_index(cache: &HashMap<PathBuf, FileState>) -> SessionFileIndex {
    let mut by_stem: HashMap<String, Vec<PathBuf>> = HashMap::new();
    let mut by_uuid: HashMap<String, Vec<PathBuf>> = HashMap::new();
    let mut all = Vec::with_capacity(cache.len());
    for path in cache.keys() {
        let name = path
            .file_name()
            .and_then(OsStr::to_str)
            .unwrap_or_default()
            .to_owned();
        let stem = name.strip_suffix(".jsonl").unwrap_or(&name).to_owned();
        by_stem.entry(stem.clone()).or_default().push(path.clone());
        if let Some(uuid) = find_uuid(&stem) {
            by_uuid.entry(uuid).or_default().push(path.clone());
        }
        all.push((name, path.clone()));
    }
    SessionFileIndex {
        by_stem,
        by_uuid,
        all,
    }
}
