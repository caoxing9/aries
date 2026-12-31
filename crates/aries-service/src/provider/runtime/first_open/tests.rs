use super::*;
use crate::platform::gatekeeper::quarantine_for_test;
use serde_json::json;
use std::{cell::RefCell, fs, os::unix::fs::PermissionsExt, rc::Rc};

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

#[tokio::test]
async fn nothing_opens_an_unapproved_cask_on_its_own() {
    let cask = cask_with_homebrew_wrapper("0181");
    let settings = json!({"command": [cask.wrapper]});
    for family in ["antigravity", "claude", "codex"] {
        let commands = crate::provider::commands(family, &settings, "/", &Default::default()).await;
        assert_eq!(commands.unwrap(), (json!([]), false), "{family}");
    }
    let config = json!({"providers": {"claude": settings}});
    assert!(crate::provider::complete::resolve(&config, Some("claude"), None).is_err());
    assert!(!cask.started.exists());
}

#[test]
fn a_refused_open_says_what_to_do_and_is_not_retried() {
    let told = |flags: &str, event: Event| {
        let cask = cask_with_homebrew_wrapper(flags);
        let heard = Rc::new(RefCell::new(Vec::new()));
        let hears = heard.clone();
        let mut emit = explaining_a_refused_open(
            "claude",
            json!({"command": [cask.wrapper]}),
            Box::new(move |event| {
                if let Event::Idle(outcome) = event {
                    hears.borrow_mut().push(outcome);
                }
            }),
        );
        emit(event);
        heard.take().remove(0)
    };
    let killed = || Outcome::failed_with(FailureKind::TransientNetwork, "signal: 9");
    assert_eq!(
        told("0181", Event::Idle(killed())),
        Outcome::failed_with(FailureKind::Fatal, NOT_ALLOWED)
    );
    assert_eq!(told("01c1", Event::Idle(killed())), killed());
    assert_eq!(
        told("0181", Event::Idle(Outcome::Canceled)),
        Outcome::Canceled
    );
}
