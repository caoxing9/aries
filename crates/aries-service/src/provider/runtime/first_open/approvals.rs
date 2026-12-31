use crate::{
    host::Shared,
    platform::{
        gatekeeper::{self, Opening},
        signature::{Signer, notarized_signer},
    },
    provider::update::launched_program,
};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    rc::Rc,
    time::{Duration, Instant},
};

const APPROVED_SIGNERS: &str = "approved-cli-signers.json";
const LOOK_AGAIN: Duration = Duration::from_secs(5 * 60);

#[derive(Clone, PartialEq, Eq, Hash)]
struct Sighting {
    program: PathBuf,
    opening: Opening,
}

#[derive(Default)]
pub(crate) struct Approvals {
    looked: HashMap<Sighting, Instant>,
    looking: bool,
}

impl Approvals {
    fn due(&mut self, programs: impl Iterator<Item = PathBuf>) -> Vec<Sighting> {
        self.looked.retain(|_, at| at.elapsed() < LOOK_AGAIN);
        let mut due = Vec::new();
        for path in programs {
            let program = launched_program(&path);
            let opening = gatekeeper::opening(&program);
            let sighting = Sighting { program, opening };
            if opening != Opening::Unrestricted && !self.looked.contains_key(&sighting) {
                self.looked.insert(sighting.clone(), Instant::now());
                due.push(sighting);
            }
        }
        due.sort_by_key(|sighting| sighting.opening != Opening::Approved);
        due
    }
}

fn carries_over(config: &serde_json::Value) -> bool {
    config["carryOverCliApproval"] != false
}

pub(crate) fn poll(shared: &Shared) {
    if !cfg!(target_os = "macos") {
        return;
    }
    let mut host = shared.borrow_mut();
    if host.approvals.looking
        || !crate::config::read(&host.home).is_ok_and(|config| carries_over(&config))
    {
        return;
    }
    let programs = host.models.tracked_programs();
    let due = host.approvals.due(programs.into_iter());
    if due.is_empty() {
        return;
    }
    host.approvals.looking = true;
    let home = host.home.clone();
    let shared = Rc::downgrade(shared);
    tokio::task::spawn_local(async move {
        remember_or_carry_over(&home, due, async |program: &Path| {
            notarized_signer(program).await
        })
        .await;
        if let Some(shared) = shared.upgrade() {
            shared.borrow_mut().approvals.looking = false;
        }
    });
}

async fn remember_or_carry_over(
    home: &Path,
    sightings: Vec<Sighting>,
    signer_of: impl AsyncFn(&Path) -> Option<Signer>,
) {
    let mut approved = approved_signers(home);
    for Sighting { program, opening } in sightings {
        if opening == Opening::AwaitsApproval && approved.is_empty() {
            continue;
        }
        let Some(signer) = signer_of(&program).await else {
            continue;
        };
        let known = approved.contains(&signer);
        if opening == Opening::Approved && !known {
            approved.push(signer);
            remember(home, &approved);
        } else if opening == Opening::AwaitsApproval
            && known
            && let Err(error) = gatekeeper::approve(&program)
        {
            eprintln!(
                "macOS's approval was not carried over to {}: {error}",
                program.display()
            );
        }
    }
}

fn approved_signers(home: &Path) -> Vec<Signer> {
    fs::read(home.join(APPROVED_SIGNERS))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn remember(home: &Path, signers: &[Signer]) {
    if let Ok(bytes) = serde_json::to_vec(signers)
        && let Err(error) = crate::state::write(home, APPROVED_SIGNERS, &bytes)
    {
        eprintln!("An approved CLI's developer was not kept: {error}");
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests;
