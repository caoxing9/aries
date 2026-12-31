use super::*;
use crate::platform::gatekeeper::quarantine_for_test;
use serde_json::json;
use std::{fs, os::unix::fs::PermissionsExt};

struct Cask {
    _dir: tempfile::TempDir,
    wrapper: PathBuf,
    program: PathBuf,
    started: PathBuf,
}

fn cask_with_homebrew_wrapper(flags: &str) -> Cask {
    let dir = tempfile::tempdir().unwrap();
    let version = dir
        .path()
        .join("Caskroom/antigravity-cli/1.6.6,5246849309868032");
    let started = dir.path().join("started");
    let program = version.join("antigravity");
    let wrapper = version.join("agy");
    fs::create_dir_all(&version).unwrap();
    fs::write(&program, [0xcf, 0xfa, 0xed, 0xfe]).unwrap();
    quarantine_for_test(&program, flags);
    fs::write(
        &wrapper,
        format!(
            "#!/bin/bash\necho 9.9.9; touch '{}'; exit 0\nAGY_CLI_DISABLE_AUTO_UPDATE=\"true\" exec \"{}\"  \"$@\"\n",
            started.display(),
            program.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o755)).unwrap();
    Cask {
        _dir: dir,
        wrapper,
        program,
        started,
    }
}

#[tokio::test]
async fn diagnostic_reads_the_version_without_opening_an_unapproved_cask() {
    let cask = cask_with_homebrew_wrapper("0181");
    let settings = json!({"command": [cask.wrapper]});
    let said = crate::provider::diagnostic("antigravity", &settings).await;
    assert!(said.contains("Version: 1.6.6\n"), "{said}");
    assert!(!cask.started.exists());
    assert_eq!(unattended_executable("antigravity", &settings), None);
}

#[tokio::test]
async fn diagnostic_asks_the_program_once_it_is_approved() {
    let cask = cask_with_homebrew_wrapper("0181");
    quarantine_for_test(&cask.program, "01c1");
    let settings = json!({"command": [cask.wrapper]});
    let said = crate::provider::diagnostic("antigravity", &settings).await;
    assert!(said.contains("Version: 9.9.9\n"), "{said}");
    assert!(cask.started.exists());
    assert_eq!(
        unattended_executable("antigravity", &settings),
        Some(cask.wrapper)
    );
}
