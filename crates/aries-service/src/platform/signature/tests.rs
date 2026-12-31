use super::*;

#[test]
fn only_a_developers_signature_that_fits_a_requirement_is_read() {
    let described = |identifier: &str, team: &str| {
        Signer::described_by(&format!(
            "Executable=/x/claude\nIdentifier={identifier}\nTeamIdentifier={team}\n"
        ))
    };
    assert_eq!(
        described("com.anthropic.claude-code", "Q6L2SF6YDW"),
        Some(Signer {
            identifier: "com.anthropic.claude-code".into(),
            team: "Q6L2SF6YDW".into(),
        })
    );
    assert_eq!(described("cli", "not set"), None);
    assert_eq!(described("cli\" or anchor apple", "Q6L2SF6YDW"), None);
    assert_eq!(described("", "Q6L2SF6YDW"), None);
    assert_eq!(Signer::described_by("Identifier=cli"), None);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_program_without_a_notarized_developer_signature_has_no_signer() {
    let dir = tempfile::tempdir().unwrap();
    let unsigned = dir.path().join("unsigned");
    std::fs::write(&unsigned, "#!/bin/sh\n").unwrap();
    assert_eq!(notarized_signer(&unsigned).await, None);
    assert_eq!(notarized_signer(Path::new("/bin/ls")).await, None);
}
