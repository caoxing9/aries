use super::*;
use crate::platform::gatekeeper::{opening, quarantine_for_test};
use serde_json::json;

struct Upgrades {
    dir: tempfile::TempDir,
}

impl Upgrades {
    fn new() -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
        }
    }

    fn put(&self, name: &str, flags: &str) -> PathBuf {
        let program = self.dir.path().join(name);
        fs::write(&program, [0xcf, 0xfa, 0xed, 0xfe]).unwrap();
        quarantine_for_test(&program, flags);
        program
    }

    async fn look(&self, program: &Path, team: Option<&str>) {
        let mut approvals = Approvals::default();
        let due = approvals.due(std::iter::once(program.to_owned()));
        assert!(
            approvals
                .due(std::iter::once(program.to_owned()))
                .is_empty()
        );
        remember_or_carry_over(self.dir.path(), due, async |_: &Path| {
            team.map(|team| Signer {
                identifier: "cli".into(),
                team: team.into(),
            })
        })
        .await;
    }
}

#[tokio::test]
async fn an_approval_is_kept_for_the_same_developer_only() {
    let upgrades = Upgrades::new();
    let first = upgrades.put("1.6.6", "0181");
    upgrades.look(&first, Some("EQHXZ8M8AV")).await;
    assert_eq!(opening(&first), Opening::AwaitsApproval, "never approved");

    quarantine_for_test(&first, "01c1");
    upgrades.look(&first, Some("EQHXZ8M8AV")).await;

    let next = upgrades.put("1.6.7", "0181");
    upgrades.look(&next, Some("EQHXZ8M8AV")).await;
    assert_eq!(opening(&next), Opening::Approved);

    let another = upgrades.put("another-developer", "0181");
    upgrades.look(&another, Some("Q6L2SF6YDW")).await;
    assert_eq!(opening(&another), Opening::AwaitsApproval);

    let not_notarized = upgrades.put("not-notarized", "0181");
    upgrades.look(&not_notarized, None).await;
    assert_eq!(opening(&not_notarized), Opening::AwaitsApproval);
}

#[test]
fn carrying_over_is_on_until_it_is_turned_off() {
    assert!(carries_over(&json!({})));
    assert!(carries_over(&json!({"carryOverCliApproval": true})));
    assert!(!carries_over(&json!({"carryOverCliApproval": false})));
}
