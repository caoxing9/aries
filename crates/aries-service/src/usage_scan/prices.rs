use super::model::{Price, now_secs, parse_price_list};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

const PRICES_URL: &str = "https://models.dev/api.json";
const FRESH_SECS: i64 = 24 * 3600;
const RETRY_FETCH_SECS: i64 = 3600;
const MIN_FETCHED_MODELS: usize = 50;

#[derive(Default)]
pub(crate) struct PriceState {
    loaded: bool,
    updated_at: i64,
    checked_at: i64,
    fetching: bool,
    live: Option<Arc<HashMap<String, Price>>>,
}

impl PriceState {
    pub(crate) fn snapshot(&self) -> Option<Arc<HashMap<String, Price>>> {
        self.live.clone()
    }
}

fn e2e_mode() -> bool {
    env::var_os("ARIES_E2E").is_some_and(|v| !v.is_empty())
}

pub(crate) fn read_kept_prices(data_dir: &Path) -> Option<(i64, HashMap<String, Price>)> {
    let raw = fs::read(data_dir.join("model-prices.json")).ok()?;
    let Value::Object(doc) = serde_json::from_slice::<Value>(&raw).ok()? else {
        return None;
    };
    let at = doc
        .get("at")
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|x| x as i64)))?;
    let rows = doc.get("prices")?.as_object()?;
    let mut prices = HashMap::new();
    for (id, row) in rows {
        let Some(arr) = row.as_array() else {
            continue;
        };
        if arr.len() < 4 {
            continue;
        }
        let nums: Option<[f64; 4]> = (0..4)
            .map(|i| arr[i].as_f64().filter(|x| x.is_finite()))
            .collect::<Option<Vec<_>>>()
            .and_then(|v| v.try_into().ok());
        if let Some([input, output, cache_write, cache_read]) = nums {
            prices.insert(
                id.clone(),
                Price {
                    input,
                    output,
                    cache_write,
                    cache_read,
                },
            );
        }
    }
    Some((at, prices))
}

pub(crate) fn save_kept_prices(data_dir: &Path, at: i64, prices: &HashMap<String, Price>) {
    if fs::create_dir_all(data_dir).is_err() {
        return;
    }
    let mut rows = serde_json::Map::with_capacity(prices.len());
    for (id, p) in prices {
        rows.insert(
            id.clone(),
            json!([p.input, p.output, p.cache_write, p.cache_read]),
        );
    }
    if let Ok(bytes) = serde_json::to_vec(&json!({ "at": at, "prices": rows })) {
        let _ = crate::state::write(data_dir, "model-prices.json", &bytes);
    }
}

async fn download_price_list() -> Option<String> {
    if cfg!(test) {
        return None;
    }
    let output = tokio::time::timeout(
        Duration::from_secs(18),
        tokio::process::Command::new("curl")
            .args([
                "-fsSL",
                "--proto",
                "=https",
                "--proto-redir",
                "=https",
                "--max-time",
                "15",
                "-H",
                "Accept: application/json",
                PRICES_URL,
            ])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8(output.stdout).ok()
}

struct FetchGuard(Arc<Mutex<PriceState>>);

impl Drop for FetchGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.0.lock() {
            guard.fetching = false;
        }
    }
}

async fn fetch_and_store_prices(data_dir: PathBuf, state: Arc<Mutex<PriceState>>) {
    let _guard = FetchGuard(state.clone());
    let Some(text) = download_price_list().await else {
        return;
    };
    let parsed = tokio::task::spawn_blocking(move || {
        let prices = parse_price_list(&text);
        if prices.len() < MIN_FETCHED_MODELS {
            return None;
        }
        let now = now_secs();
        save_kept_prices(&data_dir, now, &prices);
        Some((now, prices))
    })
    .await
    .ok()
    .flatten();
    if let Some((now, prices)) = parsed
        && let Ok(mut guard) = state.lock()
    {
        guard.updated_at = now;
        guard.live = Some(Arc::new(prices));
    }
}

pub(crate) fn load_disk_prices_blocking(data_dir: &Path, state: &Arc<Mutex<PriceState>>) {
    if e2e_mode() {
        return;
    }
    let already_has = state
        .lock()
        .map(|g| g.loaded || g.live.is_some())
        .unwrap_or(true);
    if already_has {
        return;
    }
    let Some((at, prices)) = read_kept_prices(data_dir) else {
        return;
    };
    if let Ok(mut guard) = state.lock()
        && guard.live.is_none()
    {
        guard.live = Some(Arc::new(prices));
        guard.updated_at = at;
    }
}

pub(crate) async fn refresh_prices(data_dir: PathBuf, state: Arc<Mutex<PriceState>>) {
    if e2e_mode() {
        return;
    }
    let now = now_secs();
    let loaded = state.lock().map(|g| g.loaded).unwrap_or(true);
    if !loaded {
        let read_dir = data_dir.clone();
        let kept = tokio::task::spawn_blocking(move || read_kept_prices(&read_dir))
            .await
            .ok()
            .flatten();
        let action = {
            let Ok(mut guard) = state.lock() else {
                return;
            };
            if guard.loaded {
                None
            } else {
                guard.loaded = true;
                if let Some((at, prices)) = kept {
                    guard.live = Some(Arc::new(prices));
                    guard.updated_at = at;
                    if now - at > FRESH_SECS && !guard.fetching {
                        guard.fetching = true;
                        guard.checked_at = now;
                        Some(false)
                    } else {
                        None
                    }
                } else if !guard.fetching {
                    guard.fetching = true;
                    guard.checked_at = now;
                    Some(true)
                } else {
                    None
                }
            }
        };
        match action {
            Some(true) => fetch_and_store_prices(data_dir, state).await,
            Some(false) => {
                tokio::spawn(fetch_and_store_prices(data_dir, state));
            }
            None => {}
        }
        return;
    }
    let should_bg = {
        let Ok(mut guard) = state.lock() else {
            return;
        };
        if !guard.fetching
            && now - guard.updated_at > FRESH_SECS
            && now - guard.checked_at > RETRY_FETCH_SECS
        {
            guard.fetching = true;
            guard.checked_at = now;
            true
        } else {
            false
        }
    };
    if should_bg {
        tokio::spawn(fetch_and_store_prices(data_dir, state));
    }
}
