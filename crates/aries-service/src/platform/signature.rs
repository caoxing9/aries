use serde::{Deserialize, Serialize};
use std::{
    path::Path,
    process::{Output, Stdio},
    time::Duration,
};

const CODESIGN: &str = "/usr/bin/codesign";
const CODESIGN_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Signer {
    pub(crate) identifier: String,
    pub(crate) team: String,
}

impl Signer {
    fn described_by(codesign: &str) -> Option<Self> {
        let field = |name: &str| {
            codesign
                .lines()
                .find_map(|line| line.strip_prefix(name)?.strip_prefix('='))
                .map(str::to_owned)
        };
        let signer = Self {
            identifier: field("Identifier")?,
            team: field("TeamIdentifier")?,
        };
        signer.fits_a_requirement().then_some(signer)
    }

    fn fits_a_requirement(&self) -> bool {
        let is_team = self.team.len() == 10 && self.team.bytes().all(|b| b.is_ascii_alphanumeric());
        let is_identifier = !self.identifier.is_empty()
            && self
                .identifier
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'));
        is_team && is_identifier
    }

    fn notarized_developer_id_requirement(&self) -> String {
        format!(
            "=identifier \"{}\" and anchor apple generic \
             and certificate 1[field.1.2.840.113635.100.6.2.6] exists \
             and certificate leaf[field.1.2.840.113635.100.6.1.13] exists \
             and certificate leaf[subject.OU] = \"{}\" and notarized",
            self.identifier, self.team
        )
    }
}

pub(crate) async fn notarized_signer(program: &Path) -> Option<Signer> {
    let described = codesign(&["-d", "--verbose=2"], program).await?;
    let signer = Signer::described_by(&String::from_utf8_lossy(&described.stderr))?;
    let requirement = signer.notarized_developer_id_requirement();
    let verify = [
        "--verify",
        "--strict",
        "--check-notarization",
        "-R",
        &requirement,
    ];
    codesign(&verify, program).await?;
    Some(signer)
}

async fn codesign(args: &[&str], program: &Path) -> Option<Output> {
    let run = tokio::process::Command::new(CODESIGN)
        .args(args)
        .arg(program)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    tokio::time::timeout(CODESIGN_TIMEOUT, run)
        .await
        .ok()?
        .ok()
        .filter(|output| output.status.success())
}

#[cfg(test)]
mod tests;
