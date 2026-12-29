mod caps;
mod engine;
mod lines;
mod model;
mod prices;
mod sessions;
mod store;
#[cfg(test)]
mod tests;

use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::time::{MissedTickBehavior, interval};

pub(crate) async fn local_usage(home: PathBuf) -> Result<Value, String> {
    let store = store::store_for(&home);
    store.refresh_prices().await;
    let report = tokio::task::spawn_blocking(move || store.scan_and_report_blocking(&home))
        .await
        .map_err(|error| error.to_string())??;
    Ok(json!({ "report": model::report_to_json(&report) }))
}

pub(crate) async fn space_limits(home: PathBuf) -> Result<Value, String> {
    let store = store::store_for(&home);
    let check_store = store.clone();
    let (needs_measure, view) = tokio::task::spawn_blocking(move || check_store.limits_state())
        .await
        .map_err(|error| error.to_string())??;
    if !needs_measure {
        return Ok(view.to_json());
    }
    store.refresh_prices().await;
    let view = tokio::task::spawn_blocking(move || store.measure_blocking(&home))
        .await
        .map_err(|error| error.to_string())??;
    Ok(view.to_json())
}

pub(crate) async fn set_space_cap(
    home: PathBuf,
    target_home: String,
    cap: Option<f64>,
) -> Result<Value, String> {
    if !caps::valid_target_home(&target_home) {
        return Err("Invalid space home path".into());
    }
    let store = store::store_for(&home);
    let write_store = store.clone();
    tokio::task::spawn_blocking(move || write_store.update_cap_blocking(&target_home, cap))
        .await
        .map_err(|error| error.to_string())??;
    store.refresh_prices().await;
    let view = tokio::task::spawn_blocking(move || store.measure_blocking(&home))
        .await
        .map_err(|error| error.to_string())??;
    Ok(view.to_json())
}

pub(crate) fn space_cap_refusal(home: &Path) -> Option<String> {
    store::store_for(home).space_cap_refusal(home)
}

async fn measure_if_due(home: PathBuf, force_initial: bool) {
    let store = store::store_for(&home);
    let check_store = store.clone();
    let due = tokio::task::spawn_blocking(move || check_store.measure_due(force_initial))
        .await
        .unwrap_or(false);
    if !due {
        return;
    }
    store.refresh_prices().await;
    let _ = tokio::task::spawn_blocking(move || store.measure_blocking(&home)).await;
}

pub(crate) fn spawn_periodic_measure(home: PathBuf) {
    tokio::task::spawn_local(async move {
        tokio::time::sleep(Duration::from_secs(5)).await;
        measure_if_due(home.clone(), true).await;
        let mut tick = interval(Duration::from_secs(5));
        tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        tick.tick().await;
        loop {
            tick.tick().await;
            measure_if_due(home.clone(), false).await;
        }
    });
}
