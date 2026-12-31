use std::{io, path::Path};

const USER_APPROVED: u32 = 0x0040;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Opening {
    Unrestricted,
    AwaitsApproval,
    Approved,
}

pub(crate) fn opening(program: &Path) -> Opening {
    if !is_mach_o(program) {
        return Opening::Unrestricted;
    }
    match quarantine(program).as_deref().and_then(flags) {
        None => Opening::Unrestricted,
        Some(flags) if flags & USER_APPROVED == 0 => Opening::AwaitsApproval,
        Some(_) => Opening::Approved,
    }
}

pub(crate) fn approve(program: &Path) -> io::Result<()> {
    let attribute = quarantine(program)
        .and_then(|attribute| with_user_approval(&attribute))
        .ok_or_else(|| io::Error::other("it is not quarantined"))?;
    replace_quarantine(program, &attribute)
}

fn flags(attribute: &str) -> Option<u32> {
    u32::from_str_radix(attribute.split(';').next()?, 16).ok()
}

fn with_user_approval(attribute: &str) -> Option<String> {
    let (_, provenance) = attribute.split_once(';')?;
    let approved = flags(attribute)? | USER_APPROVED;
    Some(format!("{approved:04x};{provenance}"))
}

fn is_mach_o(program: &Path) -> bool {
    use std::io::Read;
    const THIN_64_BIT: [u8; 4] = [0xcf, 0xfa, 0xed, 0xfe];
    const UNIVERSAL: [u8; 4] = [0xca, 0xfe, 0xba, 0xbe];
    let mut magic = [0u8; 4];
    std::fs::File::open(program)
        .and_then(|mut file| file.read_exact(&mut magic))
        .is_ok_and(|()| magic == THIN_64_BIT || magic == UNIVERSAL)
}

#[cfg(target_os = "macos")]
mod extended_attribute;
#[cfg(target_os = "macos")]
use extended_attribute::{quarantine, replace_quarantine};

#[cfg(not(target_os = "macos"))]
fn quarantine(_program: &Path) -> Option<String> {
    None
}

#[cfg(not(target_os = "macos"))]
fn replace_quarantine(_program: &Path, _attribute: &str) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}

#[cfg(all(test, target_os = "macos"))]
pub(crate) fn quarantine_for_test(program: &Path, flags: &str) {
    let marked = std::process::Command::new("/usr/bin/xattr")
        .args(["-w", "com.apple.quarantine"])
        .arg(format!("{flags};00000000;Test;"))
        .arg(program)
        .status()
        .unwrap();
    assert!(marked.success());
}

#[cfg(test)]
mod tests;
