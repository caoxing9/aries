use super::*;

#[test]
fn approval_is_read_from_the_quarantine_flags() {
    assert!(awaits_user_approval("0181;6b34f145;;DBAB33E0"));
    assert!(awaits_user_approval("0381;6b34f145;Homebrew Cask;DBAB33E0"));
    assert!(!awaits_user_approval("01c1;6b34f145;;DBAB33E0"));
    assert!(!awaits_user_approval(""));
    assert!(!awaits_user_approval("not flags"));
}

#[cfg(target_os = "macos")]
#[test]
fn only_a_quarantined_unapproved_program_is_asked_about() {
    const MACH_O: &[u8] = &[0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0];
    let dir = tempfile::tempdir().unwrap();
    let put = |name: &str, bytes: &[u8], flags: Option<&str>| {
        let path = dir.path().join(name);
        std::fs::write(&path, bytes).unwrap();
        if let Some(flags) = flags {
            quarantine_for_test(&path, flags);
        }
        path
    };
    assert!(asks_before_opening(&put("new", MACH_O, Some("0181"))));
    assert!(!asks_before_opening(&put("approved", MACH_O, Some("01c1"))));
    assert!(!asks_before_opening(&put("local", MACH_O, None)));
    assert!(!asks_before_opening(&put(
        "script",
        b"#!/bin/sh\n",
        Some("0181")
    )));
    assert!(!asks_before_opening(&dir.path().join("missing")));
}
