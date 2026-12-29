use serde_json::Value;
use std::{cell::RefCell, collections::HashMap, path::PathBuf};

pub(crate) fn profile_key(family: &str, settings: &Value) -> String {
    let said = format!(
        "{:?}\0{}\0{}",
        super::discovery::executable(family, settings),
        settings["command"],
        settings["env"]
    );
    let hash = said.bytes().fold(0xcbf29ce484222325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
    });
    format!("{hash:016x}")
}

pub(crate) struct ProfileModelCache {
    family: &'static str,
    #[cfg(not(test))]
    rel_store_path: &'static str,
    entries: RefCell<Option<HashMap<String, Vec<Value>>>>,
    #[cfg(test)]
    test_store: RefCell<Option<PathBuf>>,
}

impl ProfileModelCache {
    pub(crate) const fn new(family: &'static str, rel_store_path: &'static str) -> Self {
        #[cfg(test)]
        let _ = rel_store_path;
        Self {
            family,
            #[cfg(not(test))]
            rel_store_path,
            entries: RefCell::new(None),
            #[cfg(test)]
            test_store: RefCell::new(None),
        }
    }

    pub(crate) fn profile(&self, settings: &Value) -> String {
        profile_key(self.family, settings)
    }

    fn store_path(&self) -> Option<PathBuf> {
        #[cfg(test)]
        {
            self.test_store.borrow().clone()
        }
        #[cfg(not(test))]
        {
            Some(PathBuf::from(std::env::var_os("HOME")?).join(self.rel_store_path))
        }
    }

    fn with_entries<T>(&self, f: impl FnOnce(&mut HashMap<String, Vec<Value>>) -> T) -> T {
        let mut entries = self.entries.borrow_mut();
        let map = entries.get_or_insert_with(|| {
            self.store_path()
                .and_then(|path| std::fs::read(path).ok())
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default()
        });
        f(map)
    }

    fn persist(&self, entries: &HashMap<String, Vec<Value>>) {
        let Some(path) = self.store_path() else {
            return;
        };
        let Ok(bytes) = serde_json::to_vec_pretty(entries) else {
            return;
        };
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let staged = path.with_extension("json.tmp");
        if std::fs::write(&staged, bytes).is_ok() {
            let _ = std::fs::rename(&staged, &path);
        }
    }

    pub(crate) fn get(&self, settings: &Value) -> Option<Vec<Value>> {
        let key = self.profile(settings);
        self.with_entries(|entries| entries.get(&key).cloned())
    }

    pub(crate) fn update(
        &self,
        settings: &Value,
        f: impl FnOnce(Option<&Vec<Value>>) -> Option<Vec<Value>>,
    ) -> bool {
        let key = self.profile(settings);
        self.with_entries(|entries| {
            let previous = entries.get(&key);
            let Some(next) = f(previous) else {
                return false;
            };
            if previous == Some(&next) {
                return false;
            }
            entries.insert(key, next);
            self.persist(entries);
            true
        })
    }

    pub(crate) fn remove(&self, settings: &Value) {
        let key = self.profile(settings);
        self.with_entries(|entries| {
            if entries.remove(&key).is_some() {
                self.persist(entries);
            }
        });
    }

    #[cfg(test)]
    pub(crate) fn set_test_store(&self, path: Option<PathBuf>) {
        *self.test_store.borrow_mut() = path;
        *self.entries.borrow_mut() = None;
    }

    #[cfg(test)]
    pub(crate) fn reset_memory(&self) {
        *self.entries.borrow_mut() = None;
    }
}
