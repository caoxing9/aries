use super::{
    record_for_cwd,
    records::{claude_roots, codex_roots, valid_session_id},
};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant, UNIX_EPOCH},
};

const MAX_STAMP_CACHE_ENTRIES: usize = 500;
const NEGATIVE_PATH_TTL: Duration = Duration::from_secs(5);

#[derive(Clone, Hash, PartialEq, Eq)]
struct StampKey {
    family: &'static str,
    roots: Vec<PathBuf>,
    cwd: String,
    session: String,
}

struct StampEntry {
    path: Option<PathBuf>,
    cached_at: Instant,
    touched: u64,
}

#[derive(Default)]
struct StampPathCache {
    entries: HashMap<StampKey, StampEntry>,
    tick: u64,
}

impl StampPathCache {
    fn get(&mut self, key: &StampKey, negative_ttl: Duration) -> Option<Option<PathBuf>> {
        let entry = self.entries.get(key)?;
        let valid = entry.path.is_some() || entry.cached_at.elapsed() < negative_ttl;
        if !valid {
            self.entries.remove(key);
            return None;
        }
        self.tick = self.tick.wrapping_add(1);
        let entry = self.entries.get_mut(key)?;
        entry.touched = self.tick;
        Some(entry.path.clone())
    }

    fn insert(&mut self, key: StampKey, path: Option<PathBuf>) {
        self.tick = self.tick.wrapping_add(1);
        self.entries.insert(
            key,
            StampEntry {
                path,
                cached_at: Instant::now(),
                touched: self.tick,
            },
        );
        while self.entries.len() > MAX_STAMP_CACHE_ENTRIES {
            let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.touched)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.entries.remove(&oldest);
        }
    }

    fn remove(&mut self, key: &StampKey) {
        self.entries.remove(key);
    }
}

fn cache() -> &'static Mutex<StampPathCache> {
    static CACHE: OnceLock<Mutex<StampPathCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(StampPathCache::default()))
}

fn stat_stamp(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let modified = meta
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
    Some((meta.len(), modified))
}

fn stamp_one(
    config: &Value,
    provider: &str,
    cwd: &str,
    session: &str,
    negative_ttl: Duration,
) -> Option<(u64, u64)> {
    if !valid_session_id(session) {
        return None;
    }
    let settings = &config["providers"][provider];
    let family = crate::provider::family(provider, settings)?;
    let roots = match family {
        "claude" => claude_roots(settings),
        "codex" => codex_roots(settings),
        _ => return None,
    };
    let key = StampKey {
        family,
        roots,
        cwd: cwd.to_owned(),
        session: session.to_owned(),
    };
    let cached = cache()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .get(&key, negative_ttl);
    match cached {
        Some(None) => return None,
        Some(Some(path)) => {
            if let Some(stamp) = stat_stamp(&path) {
                return Some(stamp);
            }
            cache()
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .remove(&key);
        }
        None => {}
    }
    let found = record_for_cwd(family, settings, cwd, session);
    let stamp = found.as_deref().and_then(stat_stamp);
    let stored = stamp.is_some().then_some(found).flatten();
    cache()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .insert(key, stored);
    stamp
}

pub(super) fn stamps_with_ttl(
    config: &Value,
    items: &[(String, String, String)],
    negative_ttl: Duration,
) -> Vec<Option<(u64, u64)>> {
    items
        .iter()
        .map(|(provider, cwd, session)| stamp_one(config, provider, cwd, session, negative_ttl))
        .collect()
}

pub fn stamps(config: &Value, items: &[(String, String, String)]) -> Vec<Option<(u64, u64)>> {
    stamps_with_ttl(config, items, NEGATIVE_PATH_TTL)
}
