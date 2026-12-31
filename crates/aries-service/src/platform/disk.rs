use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub(crate) async fn usage(home: PathBuf) -> Result<Value, String> {
    let (total, available) = tokio::task::spawn_blocking(move || capacity(&home))
        .await
        .map_err(|e| e.to_string())?
        .ok_or("Disk usage unavailable")?;
    if total == 0 || available > total {
        return Err("Invalid disk capacity".into());
    }
    Ok(json!({ "totalBytes": total, "availableBytes": available }))
}

#[cfg(unix)]
fn capacity(path: &Path) -> Option<(u64, u64)> {
    let stats = rustix::fs::statvfs(path).ok()?;
    Some((
        stats.f_blocks.checked_mul(stats.f_frsize)?,
        stats.f_bavail.checked_mul(stats.f_frsize)?,
    ))
}

#[cfg(windows)]
fn capacity(path: &Path) -> Option<(u64, u64)> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let (mut available, mut total) = (0, 0);
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            path.as_ptr(),
            &mut available,
            &mut total,
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some((total, available))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn disk_usage_reads_the_data_volume_and_rejects_missing_paths() {
        let dir = tempfile::tempdir().unwrap();
        let data = usage(dir.path().to_owned()).await.unwrap();
        let total = data["totalBytes"].as_u64().unwrap();
        assert!(total > 0);
        assert!(data["availableBytes"].as_u64().unwrap() <= total);
        assert!(usage(dir.path().join("missing")).await.is_err());
    }
}
