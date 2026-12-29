use super::model::Spend;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env,
    ffi::OsStr,
    fs,
    path::{Component, Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const PERIODIC_MEASURE_SECS: u64 = 5 * 60;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FileStamp {
    modified: Option<SystemTime>,
    len: u64,
    #[cfg(unix)]
    ino: u64,
}

pub(crate) fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    #[cfg(unix)]
    let ino = {
        use std::os::unix::fs::MetadataExt;
        meta.ino()
    };
    Some(FileStamp {
        modified: meta.modified().ok(),
        len: meta.len(),
        #[cfg(unix)]
        ino,
    })
}

pub(crate) fn mtime_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64)
}

pub(crate) fn data_dir_with_env(home: &Path, env_dir: Option<&Path>) -> PathBuf {
    if home.file_name() == Some(OsStr::new("service"))
        && let Some(parent) = home.parent()
    {
        return parent.to_path_buf();
    }
    if home.parent().and_then(Path::file_name) == Some(OsStr::new("spaces"))
        && let Some(grandparent) = home.parent().and_then(Path::parent)
    {
        return grandparent.to_path_buf();
    }
    if let Some(dir) = env_dir.filter(|d| !d.as_os_str().is_empty() && home.starts_with(d)) {
        return dir.to_path_buf();
    }
    home.to_path_buf()
}

pub(crate) fn data_dir(home: &Path) -> PathBuf {
    let env_dir = env::var_os("ARIES_DATA_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    data_dir_with_env(home, env_dir.as_deref())
}

pub(crate) fn valid_target_home(target: &str) -> bool {
    target.starts_with('/')
        && !target.contains('\0')
        && !Path::new(target)
            .components()
            .any(|c| matches!(c, Component::ParentDir))
}

pub(crate) fn read_space_caps(dir: &Path) -> BTreeMap<String, f64> {
    let Ok(bytes) = fs::read(dir.join("space-limits.json")) else {
        return BTreeMap::new();
    };
    let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(&bytes) else {
        return BTreeMap::new();
    };
    let mut out = BTreeMap::new();
    for (home, value) in map {
        if let Some(cap) = value.as_f64().filter(|v| v.is_finite() && *v > 0.0) {
            out.insert(home, cap);
        }
    }
    out
}

pub(crate) fn write_space_caps(dir: &Path, caps: &BTreeMap<String, f64>) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    let bytes = serde_json::to_vec(caps).map_err(|error| error.to_string())?;
    crate::state::write(dir, "space-limits.json", &bytes).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(
            dir.join("space-limits.json"),
            fs::Permissions::from_mode(0o600),
        );
    }
    Ok(())
}

pub(crate) struct LimitsView {
    pub(crate) caps: BTreeMap<String, f64>,
    pub(crate) spends: BTreeMap<String, Spend>,
}

impl LimitsView {
    pub(crate) fn empty() -> Self {
        Self {
            caps: BTreeMap::new(),
            spends: BTreeMap::new(),
        }
    }

    pub(crate) fn to_json(&self) -> Value {
        let spends_map: serde_json::Map<String, Value> = self
            .spends
            .iter()
            .map(|(home, s)| (home.clone(), json!({ "spent": s.spent, "cap": s.cap })))
            .collect();
        json!({
            "caps": self.caps,
            "spends": spends_map,
        })
    }
}

#[derive(Default)]
pub(crate) struct CapSnapshot {
    caps_stamp: Option<FileStamp>,
    caps_loaded: bool,
    pub(crate) caps: BTreeMap<String, f64>,
    pub(crate) measured_stamp: Option<FileStamp>,
    pub(crate) measured_at: Option<Instant>,
    pub(crate) measured: BTreeMap<String, Spend>,
}

pub(crate) enum RefusalCheck {
    Allow,
    Deny(String),
    NeedsMeasure,
}

impl CapSnapshot {
    pub(crate) fn sync_caps(&mut self, dir: &Path) -> Option<FileStamp> {
        let stamp = file_stamp(&dir.join("space-limits.json"));
        if !self.caps_loaded || self.caps_stamp != stamp {
            self.caps = read_space_caps(dir);
            self.caps_stamp = stamp;
            self.caps_loaded = true;
        }
        stamp
    }

    pub(crate) fn update_cap(
        &mut self,
        dir: &Path,
        target_home: &str,
        cap: Option<f64>,
    ) -> Result<(), String> {
        let mut caps = read_space_caps(dir);
        if let Some(value) = cap.filter(|v| v.is_finite() && *v > 0.0) {
            let rounded = (value * 100.0).round() / 100.0;
            if rounded > 0.0 {
                caps.insert(target_home.to_owned(), rounded);
            } else {
                caps.remove(target_home);
            }
        } else {
            caps.remove(target_home);
        }
        write_space_caps(dir, &caps)?;
        self.caps = caps;
        self.caps_stamp = file_stamp(&dir.join("space-limits.json"));
        self.caps_loaded = true;
        Ok(())
    }

    pub(crate) fn limits_state(&mut self, dir: &Path) -> (bool, LimitsView) {
        let stamp = self.sync_caps(dir);
        if self.caps.is_empty() {
            self.measured.clear();
            self.measured_stamp = stamp;
            return (false, LimitsView::empty());
        }
        let needs_measure = self.measured_at.is_none() || self.measured_stamp != stamp;
        (
            needs_measure,
            LimitsView {
                caps: self.caps.clone(),
                spends: self.measured.clone(),
            },
        )
    }

    pub(crate) fn measure_due(&mut self, dir: &Path, force_initial: bool) -> bool {
        let stamp = self.sync_caps(dir);
        if self.caps.is_empty() {
            self.measured.clear();
            self.measured_stamp = stamp;
            self.measured_at = Some(Instant::now());
            return false;
        }
        if force_initial && self.measured_at.is_none() {
            return true;
        }
        self.measured_stamp != stamp
            || self
                .measured_at
                .is_none_or(|at| at.elapsed() >= Duration::from_secs(PERIODIC_MEASURE_SECS))
    }

    pub(crate) fn check_refusal(&mut self, dir: &Path, home: &Path) -> RefusalCheck {
        self.sync_caps(dir);
        let key = home.to_string_lossy();
        let Some(cap) = self.caps.get(key.as_ref()).copied() else {
            return RefusalCheck::Allow;
        };
        let Some(spend) = self.measured.get(key.as_ref()).copied() else {
            return RefusalCheck::NeedsMeasure;
        };
        if spend.spent >= cap {
            RefusalCheck::Deny(format!(
                "This space has used its monthly limit (${:.2} of ${:.2}). Ask its owner to raise it, or wait for next month.",
                spend.spent, cap
            ))
        } else {
            RefusalCheck::Allow
        }
    }
}
