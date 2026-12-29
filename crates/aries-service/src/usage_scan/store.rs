use super::{
    caps::{CapSnapshot, LimitsView, RefusalCheck, data_dir, mtime_ms},
    engine::{
        FileState, SeenKeys, aggregate_states, compact_state, drop_seen_for_states, ingest_entry,
        prune_seen_keys,
    },
    lines::{DEFAULT_CHUNK, DEFAULT_LONGEST_LINE, claude_line, codex_line, read_lines},
    model::{DAY_SECS, Price, Report, Source, Spend, local_offset, now_secs},
    prices::{PriceState, load_disk_prices_blocking, refresh_prices},
    sessions::SessionCache,
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    env, fs,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::Instant,
};

const LOOK_BACK_SECS: i64 = 31 * DAY_SECS;
const WALK_MAX_DEPTH: usize = 8;

pub(crate) fn log_roots(home: &Path) -> Vec<(Source, PathBuf)> {
    let config = crate::config::read(home).unwrap_or_default();
    let user_home = env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
    let mut out = Vec::new();
    let claude = config
        .pointer("/providers/claude/env/CLAUDE_CONFIG_DIR")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            env::var("CLAUDE_CONFIG_DIR")
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        });
    if let Some(claude) = claude {
        for dir in claude.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            out.push((Source::Claude, PathBuf::from(dir).join("projects")));
        }
    } else {
        out.push((
            Source::Claude,
            user_home.join(".config").join("claude").join("projects"),
        ));
        out.push((Source::Claude, user_home.join(".claude").join("projects")));
    }
    let codex = config
        .pointer("/providers/codex/env/CODEX_HOME")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            env::var("CODEX_HOME")
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| user_home.join(".codex"));
    out.push((Source::Codex, codex.join("sessions")));
    out.push((Source::Codex, codex.join("archived_sessions")));
    out
}

fn walk_jsonl(
    dir: &Path,
    source: Source,
    since: i64,
    depth: usize,
    out: &mut Vec<(PathBuf, Source, u64, u64)>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() {
            if depth < WALK_MAX_DEPTH {
                walk_jsonl(&path, source, since, depth + 1, out);
            }
        } else if entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.ends_with(".jsonl"))
        {
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            let modified_ms = mtime_ms(&meta);
            if meta.is_file() && (modified_ms / 1000) as i64 >= since {
                out.push((path, source, meta.len(), modified_ms));
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct ScanState {
    cache: HashMap<PathBuf, FileState>,
    seen_keys: SeenKeys,
    sessions: SessionCache,
}

impl ScanState {
    pub(crate) fn scan_roots(&mut self, roots: &[(Source, PathBuf)], now: i64) {
        let since = now - LOOK_BACK_SECS;
        prune_seen_keys(&mut self.seen_keys, now, &local_offset);
        let mut files = Vec::new();
        let mut seen_roots = HashSet::new();
        for (source, root) in roots {
            if !root.exists() {
                continue;
            }
            let real = fs::canonicalize(root).unwrap_or_else(|_| root.clone());
            if !seen_roots.insert(real) {
                continue;
            }
            walk_jsonl(root, *source, since, 0, &mut files);
        }
        let present: HashSet<PathBuf> = files.iter().map(|(p, ..)| p.clone()).collect();
        let mut dropped = HashSet::new();
        self.cache.retain(|path, state| {
            if present.contains(path) {
                true
            } else {
                dropped.insert(state.id);
                false
            }
        });
        for (path, _, size, _) in &files {
            if self.cache.get(path).is_some_and(|s| *size < s.consumed)
                && let Some(removed) = self.cache.remove(path)
            {
                dropped.insert(removed.id);
            }
        }
        drop_seen_for_states(&mut self.seen_keys, &dropped);
        for (path, source, size, modified_ms) in files {
            if let Some(state) = self.cache.get_mut(&path)
                && state.size == size
                && state.modified_ms == modified_ms
                && state.consumed > 0
            {
                compact_state(state, now, since, &local_offset, Some(&mut self.seen_keys));
                continue;
            }
            let mut state = self.cache.remove(&path).unwrap_or_else(FileState::new);
            state.size = size;
            state.modified_ms = modified_ms;
            let read_res = if state.size > state.consumed {
                let (from, to) = (state.consumed, state.size);
                let seen_keys = &mut self.seen_keys;
                read_lines(
                    &path,
                    from,
                    to,
                    DEFAULT_CHUNK,
                    DEFAULT_LONGEST_LINE,
                    |line| {
                        let entry = match source {
                            Source::Claude => claude_line(line),
                            Source::Codex => codex_line(&mut state.codex, line),
                        };
                        if let Some(entry) = entry {
                            ingest_entry(
                                &mut state,
                                entry,
                                since,
                                now,
                                &local_offset,
                                Some(seen_keys),
                            );
                        }
                    },
                )
            } else {
                Ok(state.consumed)
            };
            match read_res {
                Ok(consumed) => {
                    state.consumed = consumed;
                    compact_state(
                        &mut state,
                        now,
                        since,
                        &local_offset,
                        Some(&mut self.seen_keys),
                    );
                    self.cache.insert(path, state);
                }
                Err(_) => {
                    let mut one = HashSet::new();
                    one.insert(state.id);
                    drop_seen_for_states(&mut self.seen_keys, &one);
                }
            }
        }
        prune_seen_keys(&mut self.seen_keys, now, &local_offset);
    }

    pub(crate) fn report(&self, now: i64, live: Option<&HashMap<String, Price>>) -> Report {
        let states: Vec<&FileState> = self.cache.values().collect();
        let mut report = aggregate_states(&states, now, &local_offset, Some(&self.seen_keys), live);
        report.files = self.cache.len();
        report
    }

    pub(crate) fn measure_caps(
        &mut self,
        caps: &BTreeMap<String, f64>,
        now: i64,
        live: Option<&HashMap<String, Price>>,
    ) -> BTreeMap<String, Spend> {
        self.sessions
            .measure_caps(&self.cache, &self.seen_keys, caps, now, live)
    }
}

pub(crate) struct UsageStore {
    pub(crate) dir: PathBuf,
    prices: Arc<Mutex<PriceState>>,
    scan: Arc<Mutex<ScanState>>,
    caps: Arc<Mutex<CapSnapshot>>,
}

impl UsageStore {
    fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            prices: Arc::new(Mutex::new(PriceState::default())),
            scan: Arc::new(Mutex::new(ScanState::default())),
            caps: Arc::new(Mutex::new(CapSnapshot::default())),
        }
    }

    fn live_prices(&self) -> Option<Arc<HashMap<String, Price>>> {
        self.prices.lock().ok().and_then(|g| g.snapshot())
    }

    pub(crate) async fn refresh_prices(&self) {
        refresh_prices(self.dir.clone(), self.prices.clone()).await;
    }

    pub(crate) fn load_disk_prices_blocking(&self) {
        load_disk_prices_blocking(&self.dir, &self.prices);
    }

    pub(crate) fn scan_and_report_blocking(&self, home: &Path) -> Result<Report, String> {
        let roots = log_roots(home);
        let now = now_secs();
        let live = self.live_prices();
        let mut scan = self.scan.lock().map_err(|_| "Usage scan lock poisoned")?;
        scan.scan_roots(&roots, now);
        Ok(scan.report(now, live.as_deref()))
    }

    pub(crate) fn measure_blocking(&self, home: &Path) -> Result<LimitsView, String> {
        let (caps, stamp) = {
            let mut snap = self.caps.lock().map_err(|_| "Space cap lock poisoned")?;
            let stamp = snap.sync_caps(&self.dir);
            if snap.caps.is_empty() {
                snap.measured.clear();
                snap.measured_stamp = stamp;
                snap.measured_at = Some(Instant::now());
                return Ok(LimitsView::empty());
            }
            (snap.caps.clone(), stamp)
        };
        let roots = log_roots(home);
        let now = now_secs();
        let live = self.live_prices();
        let spends = {
            let mut scan = self.scan.lock().map_err(|_| "Usage scan lock poisoned")?;
            scan.scan_roots(&roots, now);
            scan.measure_caps(&caps, now, live.as_deref())
        };
        let mut snap = self.caps.lock().map_err(|_| "Space cap lock poisoned")?;
        let current = snap.sync_caps(&self.dir);
        if snap.caps.is_empty() {
            snap.measured.clear();
            snap.measured_stamp = current;
            snap.measured_at = Some(Instant::now());
        } else if current == stamp || snap.measured_stamp != current {
            let filtered: BTreeMap<String, Spend> = spends
                .into_iter()
                .filter_map(|(k, mut s)| {
                    let cap = snap.caps.get(&k).copied()?;
                    s.cap = cap;
                    Some((k, s))
                })
                .collect();
            snap.measured = filtered;
            snap.measured_stamp = stamp;
            snap.measured_at = Some(Instant::now());
        }
        Ok(LimitsView {
            caps: snap.caps.clone(),
            spends: snap.measured.clone(),
        })
    }

    pub(crate) fn limits_state(&self) -> Result<(bool, LimitsView), String> {
        let mut snap = self.caps.lock().map_err(|_| "Space cap lock poisoned")?;
        Ok(snap.limits_state(&self.dir))
    }

    pub(crate) fn measure_due(&self, force_initial: bool) -> bool {
        self.caps
            .lock()
            .is_ok_and(|mut snap| snap.measure_due(&self.dir, force_initial))
    }

    pub(crate) fn update_cap_blocking(
        &self,
        target_home: &str,
        cap: Option<f64>,
    ) -> Result<(), String> {
        let mut snap = self.caps.lock().map_err(|_| "Space cap lock poisoned")?;
        snap.update_cap(&self.dir, target_home, cap)
    }

    pub(crate) fn check_refusal(&self, home: &Path) -> RefusalCheck {
        let Ok(mut snap) = self.caps.lock() else {
            return RefusalCheck::Allow;
        };
        snap.check_refusal(&self.dir, home)
    }
}

static STORES: LazyLock<Mutex<HashMap<PathBuf, Arc<UsageStore>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) fn store_for(home: &Path) -> Arc<UsageStore> {
    let dir = data_dir(home);
    let mut guard = STORES.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(dir.clone())
        .or_insert_with(|| Arc::new(UsageStore::new(dir)))
        .clone()
}
