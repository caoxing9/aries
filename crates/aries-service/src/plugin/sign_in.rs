use super::{among, kept, mark};
use crate::host::Shared;
use serde_json::{Value, json};
use std::path::Path;

pub(crate) const TRY_LATER_EXIT: i32 = 75;
pub(crate) const SIGNED_OUT_EXIT: i32 = 77;
const TOLD_SIGNED_OUT: &str = "signedOut";

pub(crate) fn never_sent(code: Option<i32>) -> bool {
    matches!(code, Some(TRY_LATER_EXIT | SIGNED_OUT_EXIT))
}

pub(super) fn heard(shared: &Shared, plugin: &Value, code: Option<i32>) {
    match code {
        Some(0) => signed_in(shared, plugin),
        Some(SIGNED_OUT_EXIT) => signed_out(shared, plugin),
        _ => {}
    }
}

pub(super) fn signed_in(shared: &Shared, plugin: &Value) {
    let home = shared.borrow().home.clone();
    let id = plugin["id"].as_str().unwrap_or_default();
    if !among(&kept(&home), TOLD_SIGNED_OUT, id) {
        return;
    }
    if let Err(error) = mark(&home, TOLD_SIGNED_OUT, id, false) {
        eprintln!("The sign-in of {id} was not noted: {error}");
    }
    shared.borrow_mut().outbox.send_soon();
}

pub(super) fn forget(home: &Path, id: &str) -> Result<(), String> {
    if among(&kept(home), TOLD_SIGNED_OUT, id) {
        mark(home, TOLD_SIGNED_OUT, id, false)?;
    }
    Ok(())
}

fn signed_out(shared: &Shared, plugin: &Value) {
    let home = shared.borrow().home.clone();
    let id = plugin["id"].as_str().unwrap_or_default();
    if among(&kept(&home), TOLD_SIGNED_OUT, id) {
        return;
    }
    if let Err(error) = mark(&home, TOLD_SIGNED_OUT, id, true) {
        eprintln!("The sign-out of {id} was not noted: {error}");
        return;
    }
    let name = plugin["name"].as_str().unwrap_or(id);
    let host = shared.borrow();
    host.push.signed_out(name);
    host.publish("plugin.signed_out", json!({"pluginId":id,"name":name}));
}
