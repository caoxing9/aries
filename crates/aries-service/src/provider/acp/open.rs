use super::super::{Emit, Event, Start, runtime::rpc::RpcError};
use super::{engine::AcpCtx, wire};
use serde_json::{Value, json};
use std::io;

#[derive(Debug, Default)]
pub(crate) struct AcpCapabilities {
    pub load_session: bool,
    pub resume: bool,
    pub fork: bool,
    pub additional_dirs: bool,
    pub images: bool,
    pub auth_methods: Vec<String>,
}

impl AcpCapabilities {
    pub(crate) fn from_initialize(started: &Value) -> Self {
        let cap_flag = |pointer: &str| {
            started
                .pointer(pointer)
                .is_some_and(|v| !v.is_null() && v != &Value::Bool(false))
        };
        Self {
            load_session: started["agentCapabilities"]["loadSession"] == true,
            resume: cap_flag("/agentCapabilities/sessionCapabilities/resume"),
            fork: cap_flag("/agentCapabilities/sessionCapabilities/fork"),
            additional_dirs: cap_flag(
                "/agentCapabilities/sessionCapabilities/additionalDirectories",
            ),
            images: started.pointer("/agentCapabilities/promptCapabilities/image")
                == Some(&Value::Bool(true)),
            auth_methods: started["authMethods"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|method| method["id"].as_str().map(str::to_owned))
                .collect(),
        }
    }
}

pub(crate) fn available_modes(opened: &Value) -> Vec<String> {
    opened["modes"]["availableModes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|mode| mode["id"].as_str().map(str::to_owned))
        .collect()
}

pub(crate) fn report_config_options(options: &Value, start: &mut Start, emit: &mut Emit) {
    for (kind, field, event) in [
        (
            "model",
            &mut start.model,
            Event::Model as fn(String) -> Event,
        ),
        ("thought_level", &mut start.thinking, Event::Thinking),
    ] {
        if let Some(value) = wire::config_option(options, kind)
            .and_then(|option| option["currentValue"].as_str())
            .filter(|value| field.as_deref() != Some(*value))
        {
            *field = Some(value.to_owned());
            emit(event(value.to_owned()));
        }
    }
}

pub(crate) async fn apply_config_options(
    ctx: &mut AcpCtx<'_>,
    options: &mut Value,
    default_model: &str,
    cli_name: &str,
    mut map_err: impl FnMut(RpcError) -> io::Error,
    mut on_updated: impl FnMut(&Value, &mut AcpCtx<'_>),
) -> io::Result<()> {
    let wanted_model = ctx
        .start
        .model
        .clone()
        .filter(|model| model != default_model);
    let wanted_thinking = ctx.start.thinking.clone();
    for (kind, wanted) in [("model", wanted_model), ("thought_level", wanted_thinking)] {
        let Some(option) = wire::config_option(options, kind) else {
            continue;
        };
        let Some(wanted) = wanted.filter(|value| option["currentValue"] != *value) else {
            continue;
        };
        let available = wire::config_option_values(option).any(|entry| entry["value"] == wanted);
        if !available && kind == "model" {
            return Err(io::Error::other(format!(
                "{cli_name} does not offer model {wanted} in this session"
            )));
        }
        if available {
            let params = json!({
                "sessionId": *ctx.session,
                "configId": option["id"],
                "value": wanted,
            });
            let result = ctx
                .call_acp("session/set_config_option", params, cli_name)
                .await?
                .map_err(&mut map_err)?;
            if result["configOptions"].is_array() {
                options["configOptions"] = result["configOptions"].clone();
                on_updated(options, ctx);
            }
        }
    }
    report_config_options(options, ctx.start, ctx.emit);
    Ok(())
}
