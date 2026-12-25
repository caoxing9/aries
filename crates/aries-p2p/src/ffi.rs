//! The phones' way in: C functions (Swift calls them, `aries_p2p.h` in
//! `mobile/modules/aries-p2p/ios`) and their JNI twins on Android
//! (`dev.aries.p2p.AriesP2pNative`). One device endpoint per relay, kept
//! for as long as the app runs, on a runtime of its own.
//!
//! `forward` blocks until the computer is reached or `ms` pass: called off
//! the main thread (Expo's async functions are).

use std::{
    ffi::{CStr, CString, c_char},
    sync::OnceLock,
};

use crate::Dialer;

fn runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("aries-p2p")
            .enable_all()
            .build()
            .expect("a runtime for peer to peer")
    })
}

fn dialer() -> &'static Dialer {
    static DIALER: OnceLock<Dialer> = OnceLock::new();
    DIALER.get_or_init(Dialer::default)
}

/// `{"port": n}`, the loopback port whose connections are sessions with
/// the computer, or `{"error": "…"}`.
fn forward_json(id: &str, relay: Option<&str>, ms: u64) -> String {
    let answer = match runtime().block_on(dialer().forward(id, relay, ms)) {
        Ok(port) => serde_json::json!({ "port": port }),
        Err(e) => serde_json::json!({ "error": e }),
    };
    answer.to_string()
}

fn warm(relay: Option<String>) {
    runtime().spawn(async move {
        if let Err(e) = dialer().warm(relay.as_deref()).await {
            log::info!("peer to peer: {e}");
        }
    });
}

fn network_changed() {
    // Before anything else is asked: the next forward makes everything anew.
    dialer().paths_changed();
    runtime().spawn(async { dialer().refresh().await });
}

/// # Safety
/// `text` is null or a NUL-terminated string.
unsafe fn text_of(text: *const c_char) -> Option<String> {
    if text.is_null() {
        return None;
    }
    // SAFETY: as the caller promises.
    let s = unsafe { CStr::from_ptr(text) }
        .to_string_lossy()
        .into_owned();
    (!s.is_empty()).then_some(s)
}

/// Reaches the computer whose endpoint is `id` through `relay` (null: n0's
/// lookup) within `ms`: a JSON string ([`forward_json`]), freed with
/// [`aries_p2p_free`].
///
/// # Safety
/// `id` and `relay` are null or NUL-terminated strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn aries_p2p_forward(
    id: *const c_char,
    relay: *const c_char,
    ms: u32,
) -> *mut c_char {
    // SAFETY: as the caller promises.
    let (id, relay) = unsafe { (text_of(id).unwrap_or_default(), text_of(relay)) };
    let json = forward_json(&id, relay.as_deref(), u64::from(ms));
    CString::new(json).map_or(std::ptr::null_mut(), CString::into_raw)
}

/// The endpoint on `relay` (null: n0's) made now, in the background.
///
/// # Safety
/// `relay` is null or a NUL-terminated string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn aries_p2p_warm(relay: *const c_char) {
    // SAFETY: as the caller promises.
    warm(unsafe { text_of(relay) });
}

/// The phone's network changed, or the app is back in front after a while:
/// its endpoints and ports are made anew, on fresh sockets.
#[unsafe(no_mangle)]
pub extern "C" fn aries_p2p_network_changed() {
    network_changed();
}

/// Frees a string [`aries_p2p_forward`] gave.
///
/// # Safety
/// `text` is null or a string `aries_p2p_forward` returned, freed once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn aries_p2p_free(text: *mut c_char) {
    if !text.is_null() {
        // SAFETY: as the caller promises: made by `CString::into_raw`.
        drop(unsafe { CString::from_raw(text) });
    }
}

/// `dev.aries.p2p.AriesP2pNative`'s `external fun`s.
#[cfg(target_os = "android")]
mod android {
    use jni::{
        Env, EnvUnowned,
        errors::{LogErrorAndDefault, ThrowRuntimeExAndDefault},
        objects::{JClass, JString},
        sys::jint,
    };

    fn string(env: &Env<'_>, s: &JString<'_>) -> Option<String> {
        if s.is_null() {
            return None;
        }
        s.try_to_string(env).ok().filter(|s| !s.is_empty())
    }

    #[unsafe(no_mangle)]
    pub extern "system" fn Java_dev_aries_p2p_AriesP2pNative_forward<'local>(
        mut env: EnvUnowned<'local>,
        _: JClass<'local>,
        id: JString<'local>,
        relay: JString<'local>,
        ms: jint,
    ) -> JString<'local> {
        env.with_env(|env| -> jni::errors::Result<JString<'local>> {
            let id = string(env, &id).unwrap_or_default();
            let relay = string(env, &relay);
            let json = super::forward_json(&id, relay.as_deref(), u64::try_from(ms).unwrap_or(0));
            JString::from_str(env, json)
        })
        .resolve::<ThrowRuntimeExAndDefault>()
    }

    #[unsafe(no_mangle)]
    pub extern "system" fn Java_dev_aries_p2p_AriesP2pNative_warm<'local>(
        mut env: EnvUnowned<'local>,
        _: JClass<'local>,
        relay: JString<'local>,
    ) {
        env.with_env(|env| -> jni::errors::Result<()> {
            let relay = string(env, &relay);
            super::warm(relay);
            Ok(())
        })
        .resolve::<LogErrorAndDefault>()
    }

    #[unsafe(no_mangle)]
    pub extern "system" fn Java_dev_aries_p2p_AriesP2pNative_networkChanged(
        mut env: EnvUnowned<'_>,
        _: JClass<'_>,
    ) {
        env.with_env(|_| -> jni::errors::Result<()> {
            super::network_changed();
            Ok(())
        })
        .resolve::<LogErrorAndDefault>()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bad_id_is_an_error_in_json() {
        let id = CString::new("not an id").unwrap();
        // SAFETY: NUL-terminated strings, and the answer freed once.
        unsafe {
            let out = aries_p2p_forward(id.as_ptr(), std::ptr::null(), 1000);
            let v: serde_json::Value =
                serde_json::from_str(CStr::from_ptr(out).to_str().unwrap()).unwrap();
            assert_eq!(v["error"], "Not a peer to peer id");
            aries_p2p_free(out);
        }
    }
}
