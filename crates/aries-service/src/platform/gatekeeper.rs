use std::path::Path;

pub(crate) fn asks_before_opening(program: &Path) -> bool {
    is_mach_o(program)
        && quarantine(program).is_some_and(|attribute| awaits_user_approval(&attribute))
}

fn awaits_user_approval(attribute: &str) -> bool {
    const USER_APPROVED: u32 = 0x0040;
    attribute
        .split(';')
        .next()
        .and_then(|flags| u32::from_str_radix(flags, 16).ok())
        .is_some_and(|flags| flags & USER_APPROVED == 0)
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
fn quarantine(program: &Path) -> Option<String> {
    use std::{
        ffi::{CStr, CString, c_char, c_int, c_void},
        os::unix::ffi::OsStrExt,
    };
    unsafe extern "C" {
        fn getxattr(
            path: *const c_char,
            name: *const c_char,
            value: *mut c_void,
            size: usize,
            position: u32,
            options: c_int,
        ) -> isize;
    }
    const ATTRIBUTE: &CStr = c"com.apple.quarantine";
    let path = CString::new(program.as_os_str().as_bytes()).ok()?;
    let mut value = [0u8; 1024];
    let read = unsafe {
        getxattr(
            path.as_ptr(),
            ATTRIBUTE.as_ptr(),
            value.as_mut_ptr().cast(),
            value.len(),
            0,
            0,
        )
    };
    let read = usize::try_from(read).ok()?;
    Some(String::from_utf8_lossy(value.get(..read)?).into_owned())
}

#[cfg(not(target_os = "macos"))]
fn quarantine(_program: &Path) -> Option<String> {
    None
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
