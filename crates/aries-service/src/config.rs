use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::SystemTime,
};

#[derive(Clone, PartialEq, Eq)]
struct ConfigRev {
    exists: bool,
    modified: Option<SystemTime>,
    len: u64,
    #[cfg(unix)]
    ino: u64,
}

impl ConfigRev {
    fn from_metadata(meta: &fs::Metadata) -> Self {
        Self {
            exists: true,
            modified: meta.modified().ok(),
            len: meta.len(),
            #[cfg(unix)]
            ino: {
                use std::os::unix::fs::MetadataExt;
                meta.ino()
            },
        }
    }

    fn missing() -> Self {
        Self {
            exists: false,
            modified: None,
            len: 0,
            #[cfg(unix)]
            ino: 0,
        }
    }

    fn read(path: &Path) -> Self {
        match fs::metadata(path) {
            Ok(meta) => Self::from_metadata(&meta),
            Err(_) => Self::missing(),
        }
    }
}

fn cache() -> &'static Mutex<HashMap<PathBuf, (ConfigRev, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, (ConfigRev, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn read(home: &Path) -> io::Result<Value> {
    let path = home.join("config.json");
    let rev = ConfigRev::read(&path);
    if let Some((cached_rev, value)) = cache().lock().unwrap_or_else(|p| p.into_inner()).get(&path)
        && *cached_rev == rev
    {
        return Ok(value.clone());
    }
    let (fd_rev, value) = match fs::File::open(&path) {
        Ok(mut file) => {
            let meta_before = file.metadata()?;
            let rev_before = ConfigRev::from_metadata(&meta_before);
            let mut bytes = Vec::with_capacity(meta_before.len() as usize);
            io::Read::read_to_end(&mut file, &mut bytes)?;
            let rev_after = ConfigRev::from_metadata(&file.metadata()?);
            let mut value = serde_json::from_slice(&bytes)?;
            crate::roles::remove_legacy_delivery(&mut value);
            ((rev_before == rev_after).then_some(rev_before), value)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            (Some(ConfigRev::missing()), json!({}))
        }
        Err(error) => return Err(error),
    };
    if let Some(fd_rev) = fd_rev
        && ConfigRev::read(&path) == fd_rev
    {
        let mut guard = cache().lock().unwrap_or_else(|p| p.into_inner());
        if guard.len() >= 64 && !guard.contains_key(&path) {
            guard.clear();
        }
        guard.insert(path, (fd_rev, value.clone()));
    }
    Ok(value)
}

fn merge(target: &mut Value, patch: &Value) {
    if let Some(fields) = patch.as_object() {
        if !target.is_object() {
            *target = json!({});
        }
        for (key, value) in fields {
            merge(&mut target[key], value)
        }
    } else {
        *target = patch.clone()
    }
}

pub fn update(home: &Path, patch: &Value) -> io::Result<Value> {
    let mut config = read(home)?;
    crate::orchestration::Limits::validate(patch).map_err(io::Error::other)?;
    let mut changes = patch.clone();
    let object = changes
        .as_object_mut()
        .ok_or_else(|| io::Error::other("Expected a config object"))?;
    let restore = object.remove("restoreDefaultRoles") == Some(Value::Bool(true));
    if let Some(ids) = object.remove("removeProviders") {
        for id in ids
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if let Some(providers) = config["providers"].as_object_mut() {
                providers.remove(id);
            }
        }
    }
    let prior_roles = (restore
        || changes.pointer("/orchestration/roles").is_some()
        || changes.get("providers").is_some() && config["orchestration"]["roles"].is_array())
    .then(|| config["orchestration"]["roles"].clone());
    merge(&mut config, &changes);
    crate::roles::remove_legacy_delivery(&mut config);
    if restore {
        crate::roles::restore(&mut config).map_err(io::Error::other)?;
    }
    if let Some(previous) = prior_roles {
        crate::roles::validate(&config, &previous).map_err(io::Error::other)?;
    }
    crate::state::write(home, "config.json", &serde_json::to_vec_pretty(&config)?)?;
    let path = home.join("config.json");
    cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .remove(&path);
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_uses_fd_metadata_and_does_not_poison_cache_on_replace() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        assert_eq!(read(home).unwrap(), json!({}));

        update(home, &json!({"version": 1})).unwrap();
        assert_eq!(read(home).unwrap()["version"], json!(1));

        let home_writer = home.to_path_buf();
        let home_reader = home.to_path_buf();
        let writer = std::thread::spawn(move || {
            for i in 2..=60 {
                update(&home_writer, &json!({"version": i})).unwrap();
            }
        });
        let reader = std::thread::spawn(move || {
            let mut last = 0i64;
            for _ in 0..120 {
                let val = read(&home_reader).unwrap();
                let current = val["version"].as_i64().unwrap_or(0);
                assert!(current >= last);
                last = current;
            }
        });
        writer.join().unwrap();
        reader.join().unwrap();

        assert_eq!(read(home).unwrap()["version"], json!(60));
    }
}
