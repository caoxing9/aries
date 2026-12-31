use std::{
    ffi::{CStr, CString, c_char, c_int, c_void},
    io,
    os::unix::ffi::OsStrExt,
    path::Path,
};

const QUARANTINE: &CStr = c"com.apple.quarantine";
const XATTR_REPLACE: c_int = 0x0004;

unsafe extern "C" {
    fn getxattr(
        path: *const c_char,
        name: *const c_char,
        value: *mut c_void,
        size: usize,
        position: u32,
        options: c_int,
    ) -> isize;
    fn setxattr(
        path: *const c_char,
        name: *const c_char,
        value: *const c_void,
        size: usize,
        position: u32,
        options: c_int,
    ) -> c_int;
}

pub(super) fn quarantine(program: &Path) -> Option<String> {
    let path = CString::new(program.as_os_str().as_bytes()).ok()?;
    let mut value = [0u8; 1024];
    let read = unsafe {
        getxattr(
            path.as_ptr(),
            QUARANTINE.as_ptr(),
            value.as_mut_ptr().cast(),
            value.len(),
            0,
            0,
        )
    };
    let read = usize::try_from(read).ok()?;
    Some(String::from_utf8_lossy(value.get(..read)?).into_owned())
}

pub(super) fn replace_quarantine(program: &Path, attribute: &str) -> io::Result<()> {
    let path = CString::new(program.as_os_str().as_bytes())?;
    let written = unsafe {
        setxattr(
            path.as_ptr(),
            QUARANTINE.as_ptr(),
            attribute.as_ptr().cast(),
            attribute.len(),
            0,
            XATTR_REPLACE,
        )
    };
    if written == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}
