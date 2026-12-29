use std::{
    collections::{BTreeMap, HashMap},
    io::Write,
    path::Path,
    time::SystemTime,
};

use aries_push::{ActivityTokens, Events, Record, ServiceFile, Wants};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use serde_json::{Value, json};

const APP_ICON_IDS: &[&str] = &[
    "horns",
    "synthwave",
    "ember",
    "slime",
    "jelly",
    "inky",
    "lotus",
    "ivory",
    "suspenders",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ForgottenDevice {
    pub(super) device: String,
    pub(super) pairing: String,
}

impl ForgottenDevice {
    pub(super) fn to_json(&self) -> Value {
        json!({ "device": self.device, "pairing": self.pairing })
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct StoredPushState {
    pub(super) file: ServiceFile,
    pub(super) device_ids: HashMap<String, String>,
    pub(super) pending_forgotten: Vec<ForgottenDevice>,
}

pub(super) fn file_stamp(home: &Path) -> Option<(SystemTime, u64)> {
    let meta = std::fs::metadata(ServiceFile::path(home)).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

pub(super) fn load(home: &Path) -> StoredPushState {
    let Ok(raw) = std::fs::read_to_string(ServiceFile::path(home)) else {
        return StoredPushState::default();
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return StoredPushState::default();
    };
    let file = ServiceFile::from_json(&value);
    let mut device_ids = HashMap::new();
    if let Some(entries) = value.get("deviceIds").and_then(Value::as_object) {
        for (token, device) in entries {
            let Some(device) = device.as_str().filter(|d| !d.is_empty()) else {
                continue;
            };
            if file.devices.iter().any(|w| w.token == *token) {
                device_ids.insert(token.clone(), device.to_owned());
            }
        }
    }
    let mut pending_forgotten = Vec::new();
    if let Some(entries) = value.get("forgotten").and_then(Value::as_array) {
        for entry in entries {
            let Some(device) = entry
                .get("device")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let Some(pairing) = entry
                .get("pairing")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            push_unique_forgotten(
                &mut pending_forgotten,
                ForgottenDevice {
                    device: device.to_owned(),
                    pairing: pairing.to_owned(),
                },
            );
        }
    }
    StoredPushState {
        file,
        device_ids,
        pending_forgotten,
    }
}

pub(super) fn save(home: &Path, state: &StoredPushState) -> std::io::Result<()> {
    let mut value = state.file.to_json();
    if !state.device_ids.is_empty() {
        let sorted: BTreeMap<&str, &str> = state
            .device_ids
            .iter()
            .map(|(token, device)| (token.as_str(), device.as_str()))
            .collect();
        let map: serde_json::Map<String, Value> = sorted
            .into_iter()
            .map(|(token, device)| (token.to_owned(), json!(device)))
            .collect();
        value["deviceIds"] = Value::Object(map);
    }
    if !state.pending_forgotten.is_empty() {
        value["forgotten"] = Value::Array(
            state
                .pending_forgotten
                .iter()
                .map(ForgottenDevice::to_json)
                .collect(),
        );
    }
    std::fs::create_dir_all(home)?;
    let mut temp = tempfile::NamedTempFile::new_in(home)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    temp.write_all(value.to_string().as_bytes())?;
    temp.as_file().sync_all()?;
    temp.persist(ServiceFile::path(home))
        .map_err(|error| error.error)?;
    Ok(())
}

pub(super) fn apply_register(state: &mut StoredPushState, request: &Value) -> bool {
    let mut changed = ensure_id(
        &mut state.file,
        request["baseId"].as_str(),
        request["space"].as_str(),
    );
    let device = request["device"].as_str().unwrap_or_default();
    if device.is_empty() {
        return changed;
    }
    let wants = wants_from_register(request);
    let before_devices = state.file.devices.clone();
    let before_ids = state.device_ids.clone();
    state.file.devices.retain(|existing| {
        let same_device = state
            .device_ids
            .get(&existing.token)
            .is_some_and(|id| id == device);
        let same_token = !wants.token.is_empty() && existing.token == wants.token;
        !same_device && !same_token
    });
    prune_device_ids(&mut state.device_ids, &state.file.devices);
    if !wants.token.is_empty() {
        state
            .device_ids
            .insert(wants.token.clone(), device.to_owned());
        state.file.devices.push(wants);
    }
    if state.file.devices != before_devices || state.device_ids != before_ids {
        changed = true;
    }
    changed
}

pub(super) fn apply_sync_auth(
    home: &Path,
    state: &mut StoredPushState,
    request: &Value,
) -> Result<(bool, Vec<ForgottenDevice>, bool), String> {
    let mut changed = ensure_id(
        &mut state.file,
        request["baseId"].as_str(),
        request["space"].as_str(),
    );
    if let Some(secret_value) = request.get("secret") {
        let secret = parse_secret(secret_value)?;
        if state.file.secret != secret {
            state.file.secret = secret;
            changed = true;
        }
    }
    if let Some(gateway_value) = request.get("gateway") {
        let raw_gateway = gateway_value.as_str().map(str::trim).unwrap_or_default();
        let requested_tls = request.get("tls").and_then(Value::as_bool).unwrap_or(false);
        let (gateway, tls) = if aries_push::gateway_url(raw_gateway, requested_tls, "").is_some() {
            (raw_gateway.to_owned(), requested_tls)
        } else {
            (String::new(), false)
        };
        if state.file.gateway != gateway || state.file.tls != tls {
            state.file.gateway = gateway;
            state.file.tls = tls;
            changed = true;
        }
    } else if let Some(requested_tls) = request.get("tls").and_then(Value::as_bool) {
        let tls = !state.file.gateway.is_empty() && requested_tls;
        if state.file.tls != tls {
            state.file.tls = tls;
            changed = true;
        }
    }
    let mut drained = std::mem::take(&mut state.pending_forgotten);
    if !drained.is_empty() {
        changed = true;
    }
    let had_legacy = home.join("push-forgotten.json").exists();
    if had_legacy {
        for (device, pairing) in aries_push::forgotten(home) {
            if remove_forgotten_device(state, &device, &pairing) {
                changed = true;
            }
            push_unique_forgotten(&mut drained, ForgottenDevice { device, pairing });
        }
    }
    if let Some(tokens_value) = request.get("tokens").and_then(Value::as_array) {
        let tokens: Vec<String> = tokens_value
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        if state.file.tokens != tokens {
            state.file.tokens = tokens;
            changed = true;
        }
        let before = state.file.devices.len();
        state
            .file
            .devices
            .retain(|wants| state.file.tokens.contains(&wants.pairing));
        if state.file.devices.len() != before {
            prune_device_ids(&mut state.device_ids, &state.file.devices);
            changed = true;
        }
    }
    Ok((changed, drained, had_legacy))
}

pub(super) fn record_forgotten(state: &mut StoredPushState, device: &str, pairing: &str) {
    remove_forgotten_device(state, device, pairing);
    push_unique_forgotten(
        &mut state.pending_forgotten,
        ForgottenDevice {
            device: device.to_owned(),
            pairing: pairing.to_owned(),
        },
    );
}

fn remove_forgotten_device(state: &mut StoredPushState, device: &str, pairing: &str) -> bool {
    let before = state.file.devices.len();
    let matched_tracked = state.file.devices.iter().any(|wants| {
        wants.pairing == pairing
            && state
                .device_ids
                .get(&wants.token)
                .is_some_and(|id| id == device)
    });
    if matched_tracked {
        state.file.devices.retain(|wants| {
            !(wants.pairing == pairing
                && state
                    .device_ids
                    .get(&wants.token)
                    .is_some_and(|id| id == device))
        });
    } else {
        state.file.devices.retain(|wants| {
            !(wants.pairing == pairing && !state.device_ids.contains_key(&wants.token))
        });
    }
    prune_device_ids(&mut state.device_ids, &state.file.devices);
    before != state.file.devices.len()
}

fn prune_device_ids(device_ids: &mut HashMap<String, String>, devices: &[Wants]) {
    device_ids.retain(|token, _| devices.iter().any(|w| w.token == *token));
}

fn push_unique_forgotten(list: &mut Vec<ForgottenDevice>, item: ForgottenDevice) {
    if !list.contains(&item) {
        list.push(item);
    }
}

fn ensure_id(file: &mut ServiceFile, base_id: Option<&str>, space: Option<&str>) -> bool {
    if !file.id.is_empty() {
        return false;
    }
    let base = base_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
    let space = space.filter(|s| !s.is_empty());
    let record = Record {
        id: base,
        ..Default::default()
    };
    file.id = record.space_id(space);
    true
}

fn parse_secret(value: &Value) -> Result<Option<[u8; 32]>, String> {
    match value {
        Value::Null => Ok(None),
        Value::String(raw) if raw.trim().is_empty() => Ok(None),
        Value::String(raw) => {
            let decoded = B64
                .decode(raw.trim())
                .map_err(|_| "Invalid push secret".to_owned())?;
            let bytes: [u8; 32] = decoded
                .try_into()
                .map_err(|_| "Invalid push secret".to_owned())?;
            Ok(Some(bytes))
        }
        _ => Err("Invalid push secret".to_owned()),
    }
}

pub(super) fn activity_from_json(value: Option<&Value>) -> ActivityTokens {
    let token = |key: &str| {
        value
            .and_then(|v| v.get(key))
            .and_then(Value::as_str)
            .filter(|t| aries_push::hex_token(t))
            .unwrap_or_default()
            .to_owned()
    };
    ActivityTokens {
        start: token("start"),
        live: token("live"),
    }
}

fn valid_app_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 155
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
}

fn valid_icon_id(value: &str) -> bool {
    APP_ICON_IDS.contains(&value)
}

fn wants_from_register(request: &Value) -> Wants {
    let text = |key: &str| {
        request
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    let env = if request["env"].as_str() == Some("development") {
        "development"
    } else {
        "production"
    }
    .to_owned();
    let app = request["app"]
        .as_str()
        .filter(|value| valid_app_id(value))
        .unwrap_or_default()
        .to_owned();
    let icon = request["icon"]
        .as_str()
        .filter(|value| valid_icon_id(value))
        .unwrap_or_default()
        .to_owned();
    let space = request["space"]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    Wants {
        token: text("token"),
        env,
        app,
        lang: text("lang"),
        icon,
        hide: request["hide"].as_bool().unwrap_or(false),
        pairing: text("pairing"),
        space,
        events: Events::from_json(request.get("events")),
        activity: activity_from_json(request.get("activity")),
    }
}
