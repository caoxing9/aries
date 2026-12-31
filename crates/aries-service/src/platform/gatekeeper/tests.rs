use super::*;

#[test]
fn approving_changes_the_flags_alone() {
    assert_eq!(
        with_user_approval("0181;6b34f145;Homebrew Cask;DBAB33E0").as_deref(),
        Some("01c1;6b34f145;Homebrew Cask;DBAB33E0")
    );
    assert_eq!(with_user_approval("not flags;6b34f145"), None);
    assert_eq!(with_user_approval(""), None);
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
    let new = put("new", MACH_O, Some("0181"));
    assert_eq!(opening(&new), Opening::AwaitsApproval);
    approve(&new).unwrap();
    assert_eq!(opening(&new), Opening::Approved);

    let local = put("local", MACH_O, None);
    assert_eq!(opening(&local), Opening::Unrestricted);
    assert!(approve(&local).is_err());
    assert_eq!(quarantine(&local), None);

    let script = put("script", b"#!/bin/sh\n", Some("0181"));
    assert_eq!(opening(&script), Opening::Unrestricted);
    assert_eq!(opening(&dir.path().join("missing")), Opening::Unrestricted);
}
