use super::*;

pub(super) fn normalize_target_tokens(s: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    for ch in s.chars() {
        if ch.is_ascii_alphanumeric() {
            cur.push(ch.to_ascii_lowercase());
        } else if !cur.is_empty() {
            tokens.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }
    tokens
}

pub(super) fn score_model_match(wanted: &str, model: &Value) -> Option<(u8, u8, Reverse<usize>)> {
    let w = wanted.trim();
    if w.is_empty() {
        return None;
    }
    let id = model["id"].as_str().unwrap_or_default();
    let label = model["label"].as_str().unwrap_or_default();
    if id.is_empty() && label.is_empty() {
        return None;
    }
    let id_suffix = id.rsplit('/').next().unwrap_or(id);
    let w_low = w.to_ascii_lowercase();
    let id_low = id.to_ascii_lowercase();
    let label_low = label.to_ascii_lowercase();
    let w_tokens = normalize_target_tokens(w);
    let w_norm = w_tokens.join(" ");
    let id_tokens = normalize_target_tokens(id);
    let id_norm = id_tokens.join(" ");
    let suffix_tokens = normalize_target_tokens(id_suffix);
    let suffix_norm = suffix_tokens.join(" ");
    let label_tokens = normalize_target_tokens(label);
    let label_norm = label_tokens.join(" ");

    let tier = if id_low == w_low || label_low == w_low {
        100
    } else if id_suffix.eq_ignore_ascii_case(w) {
        90
    } else if !w_norm.is_empty()
        && (id_norm == w_norm || suffix_norm == w_norm || label_norm == w_norm)
    {
        80
    } else if !w_tokens.is_empty()
        && (w_tokens.iter().all(|t| suffix_tokens.contains(t))
            || w_tokens.iter().all(|t| label_tokens.contains(t)))
    {
        70
    } else if !w_tokens.is_empty() && w_tokens.iter().all(|t| id_tokens.contains(t)) {
        60
    } else if !w_norm.is_empty() && (id_norm.contains(&w_norm) || label_norm.contains(&w_norm)) {
        50
    } else if id_low.contains(&w_low) || label_low.contains(&w_low) {
        40
    } else {
        return None;
    };

    let is_default = u8::from(model["isDefault"] == true);
    Some((tier, is_default, Reverse(id.len())))
}

/// Lists enabled providers and their discovered models, capabilities, sign-in
/// state, and any already-cached quota snapshot (non-blocking; never spawns CLIs).
pub(crate) fn list_targets(config: &Value) -> Value {
    let snapshot = provider::snapshot(config);
    let entries: Vec<Value> = snapshot["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| e["enabled"] != false)
        .map(|e| {
            let prov = e["provider"].as_str().unwrap_or_default();
            target_item(e, crate::account::cached_quota(prov))
        })
        .collect();
    json!({ "providers": entries })
}

pub(super) fn target_item(e: &Value, quota: Option<Value>) -> Value {
    let models: Vec<Value> = e["models"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|m| {
            let mut model = json!({
                "id": m["id"],
                "label": m["label"],
                "isDefault": m["isDefault"] == true,
            });
            let efforts: Vec<&Value> = m["thinkingOptions"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|o| &o["id"])
                .filter(|id| id.is_string())
                .collect();
            if !efforts.is_empty() {
                model["efforts"] = json!(efforts);
            }
            model
        })
        .collect();
    let mut item = json!({
        "provider": e["provider"],
        "label": e["label"],
        "family": e["family"],
        "enabled": e["enabled"] == true,
        "status": e["status"],
        "signedIn": e["signedIn"] == true,
        "allowAutoRoute": e["allowAutoRoute"] != false,
        "models": models,
        "capabilities": e["capabilities"],
    });
    if e["roles"].is_array() {
        item["roles"] = e["roles"].clone();
    }
    if let Some(note) = e["orchestrationNote"].as_str().filter(|s| !s.is_empty()) {
        item["note"] = json!(note);
    }
    if let Some(quota) = quota {
        item["quota"] = quota;
    }
    item
}

pub(super) fn pick_entry_model(entry: &Value, wanted: Option<&str>) -> Option<String> {
    let models = entry["models"].as_array();
    if let Some(w) = wanted.map(str::trim).filter(|s| !s.is_empty()) {
        let best = models
            .into_iter()
            .flatten()
            .filter_map(|m| {
                let score = score_model_match(w, m)?;
                let id = m["id"].as_str()?;
                Some((score, id.to_owned()))
            })
            .max_by_key(|(score, _)| *score);
        if let Some((_, id)) = best {
            return Some(id);
        }
        return Some(w.to_owned());
    }
    crate::provider::default_model(&entry["models"], entry).map(str::to_owned)
}

pub(super) fn provider_display_label(entry: &Value, prov: &str) -> String {
    if let Some(label) = entry["label"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return label.to_owned();
    }
    let mut chars = prov.chars();
    match chars.next() {
        None => String::new(),
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
    }
}

const NO_SUBSTITUTION_GUIDANCE: &str =
    "Do not substitute another target or fall back to automatic routing.";

#[derive(Clone, Debug, PartialEq, Eq)]
enum TargetRefusal {
    Empty,
    Disabled {
        provider: String,
    },
    ManualOnly {
        provider: String,
    },
    Unresolved {
        spec: String,
        ready: Vec<String>,
    },
    FallbacksExhausted {
        spec: String,
        fallbacks: Vec<String>,
    },
}

impl TargetRefusal {
    fn into_message(self) -> String {
        match self {
            Self::Empty => "Target provider or model is required".to_owned(),
            Self::Disabled { provider } => {
                format!("Provider '{provider}' is disabled. {NO_SUBSTITUTION_GUIDANCE}")
            }
            Self::ManualOnly { provider } => format!(
                "'{provider}' is reserved for the user's manual use (allowAutoRoute=false) and cannot be chosen by an agent. {NO_SUBSTITUTION_GUIDANCE} If the user asked for it, ask them to start their message with @{provider} to address it directly."
            ),
            Self::Unresolved { spec, ready } => {
                let available = if ready.is_empty() {
                    "none".to_owned()
                } else {
                    ready.join("; ")
                };
                format!(
                    "'{spec}' is not a configured Aries target. Ready providers: {available}. Run `aries delegate --list` for all configured targets. {NO_SUBSTITUTION_GUIDANCE}"
                )
            }
            Self::FallbacksExhausted { spec, fallbacks } => format!(
                "Primary target '{spec}' is unavailable and all explicit fallbacks ({}) failed. {NO_SUBSTITUTION_GUIDANCE}",
                fallbacks.join(", ")
            ),
        }
    }
}

fn ready_provider_summaries(entries: &[Value]) -> Vec<String> {
    entries
        .iter()
        .filter(|e| e["enabled"] != false && e["status"] == "ready" && e["allowAutoRoute"] != false)
        .filter_map(|e| {
            let prov = e["provider"].as_str()?;
            let sample: Vec<&str> = e["models"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|m| m["id"].as_str())
                .take(3)
                .collect();
            Some(if sample.is_empty() {
                prov.to_owned()
            } else {
                format!("{prov} ({})", sample.join(", "))
            })
        })
        .collect()
}

pub(crate) fn resolve_target(
    config: &Value,
    spec: &str,
) -> Result<(String, &'static str, Option<String>), String> {
    resolve_target_with_entries(config, &snapshot_entries(config), spec)
        .map_err(TargetRefusal::into_message)
}

fn resolve_target_with_entries(
    config: &Value,
    entries: &[Value],
    spec: &str,
) -> Result<(String, &'static str, Option<String>), TargetRefusal> {
    let spec = spec.trim();
    if spec.is_empty() {
        return Err(TargetRefusal::Empty);
    }

    if let Some((prov_raw, model_raw)) = spec.split_once(':') {
        let prov = prov_raw.trim();
        let settings = &config["providers"][prov];
        if settings["enabled"] == false {
            return Err(TargetRefusal::Disabled {
                provider: prov.to_owned(),
            });
        }
        let Some(family) = provider::family(prov, settings) else {
            return Err(TargetRefusal::Unresolved {
                spec: spec.to_owned(),
                ready: ready_provider_summaries(entries),
            });
        };
        let entry = entries
            .iter()
            .find(|e| e["provider"].as_str() == Some(prov))
            .cloned()
            .unwrap_or(Value::Null);
        let model = pick_entry_model(&entry, Some(model_raw));
        return Ok((prov.to_owned(), family, model));
    }

    let settings = &config["providers"][spec];
    if let Some(family) = provider::family(spec, settings) {
        if settings["enabled"] == false {
            return Err(TargetRefusal::Disabled {
                provider: spec.to_owned(),
            });
        }
        let entry = entries
            .iter()
            .find(|e| e["provider"].as_str() == Some(spec))
            .cloned()
            .unwrap_or(Value::Null);
        return Ok((spec.to_owned(), family, pick_entry_model(&entry, None)));
    }

    let mut label_hit: Option<(u8, String, &'static str, Option<String>)> = None;
    let mut disabled_label_hit: Option<String> = None;
    for entry in entries {
        let Some(prov) = entry["provider"].as_str() else {
            continue;
        };
        let Some(family) = provider::family(prov, &config["providers"][prov]) else {
            continue;
        };
        if entry["label"]
            .as_str()
            .is_some_and(|l| l.eq_ignore_ascii_case(spec))
        {
            if entry["enabled"] == false {
                if disabled_label_hit.is_none() {
                    disabled_label_hit = Some(prov.to_owned());
                }
                continue;
            }
            let ready = u8::from(entry["status"] == "ready");
            if label_hit.as_ref().is_none_or(|(r, ..)| ready > *r) {
                label_hit = Some((
                    ready,
                    prov.to_owned(),
                    family,
                    pick_entry_model(entry, None),
                ));
            }
        }
    }
    if let Some((_, prov, family, model)) = label_hit {
        return Ok((prov, family, model));
    }

    let mut best_model: Option<((u8, u8, u8, Reverse<usize>), String, &'static str, String)> = None;
    for entry in entries {
        if entry["enabled"] == false {
            continue;
        }
        let Some(prov) = entry["provider"].as_str() else {
            continue;
        };
        let Some(family) = provider::family(prov, &config["providers"][prov]) else {
            continue;
        };
        let ready = u8::from(entry["status"] == "ready");
        for m in entry["models"].as_array().into_iter().flatten() {
            let Some((tier, is_default, rev_len)) = score_model_match(spec, m) else {
                continue;
            };
            let Some(model_id) = m["id"].as_str() else {
                continue;
            };
            let key = (ready, tier, is_default, rev_len);
            if best_model.as_ref().is_none_or(|(k, ..)| key > *k) {
                best_model = Some((key, prov.to_owned(), family, model_id.to_owned()));
            }
        }
    }
    if let Some((_, prov, family, model)) = best_model {
        return Ok((prov, family, Some(model)));
    }
    if let Some(provider) = disabled_label_hit {
        return Err(TargetRefusal::Disabled { provider });
    }

    Err(TargetRefusal::Unresolved {
        spec: spec.to_owned(),
        ready: ready_provider_summaries(entries),
    })
}

/// Declarative Meta-Router specification (zero vendor hardcoding).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RouteSpec {
    /// `"any"` | `"different_provider"` | `"different_family"`
    pub strategy: String,
    pub prefer_quota: bool,
    pub require_capabilities: Vec<String>,
    pub exclude_providers: Vec<String>,
    /// Strictly opt-in ordered fallback target specs (`provider` or `provider:model`).
    pub fallback: Vec<String>,
}

impl Default for RouteSpec {
    fn default() -> Self {
        Self {
            strategy: "any".to_owned(),
            prefer_quota: false,
            require_capabilities: Vec::new(),
            exclude_providers: Vec::new(),
            fallback: Vec::new(),
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct RouteCandidate {
    pub provider: String,
    pub family: &'static str,
    pub label: String,
    pub model: Option<String>,
    pub signed_in: bool,
    pub remaining_quota_pct: Option<f64>,
    pub eligible: bool,
    pub excluded_reason: Option<String>,
}

impl RouteCandidate {
    fn to_json(&self) -> Value {
        let mut obj = json!({
            "provider": self.provider,
            "family": self.family,
            "label": self.label,
            "model": self.model,
            "signedIn": self.signed_in,
            "eligible": self.eligible,
        });
        if let Some(pct) = self.remaining_quota_pct {
            obj["remainingQuotaPct"] = json!((pct * 10.0).round() / 10.0);
        }
        if let Some(ref reason) = self.excluded_reason {
            obj["excludedReason"] = json!(reason);
        }
        obj
    }
}

#[derive(Clone, Debug)]
pub(crate) struct RouteResolution {
    pub provider: String,
    pub family: &'static str,
    pub label: String,
    pub model: Option<String>,
    pub reason: String,
    pub used_fallback: bool,
    pub candidates: Vec<RouteCandidate>,
}

impl RouteResolution {
    pub(super) fn to_json(&self) -> Value {
        json!({
            "provider": self.provider,
            "family": self.family,
            "label": self.label,
            "model": self.model,
            "reason": self.reason,
            "usedFallback": self.used_fallback,
            "candidates": self.candidates.iter().map(RouteCandidate::to_json).collect::<Vec<_>>(),
        })
    }
}

pub(super) fn validate_route_strategy(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    match s {
        "" | "any" => Ok("any".to_owned()),
        "different_provider" | "different_family" => Ok(s.to_owned()),
        other => Err(format!(
            "Unsupported route strategy '{other}' (expected 'any', 'different_provider', or 'different_family')"
        )),
    }
}

pub(super) fn string_list_field(val: &Value, key: &str, alt_key: Option<&str>) -> Vec<String> {
    let arr = val
        .get(key)
        .filter(|v| v.is_array())
        .or_else(|| alt_key.and_then(|k| val.get(k)).filter(|v| v.is_array()))
        .and_then(Value::as_array);
    arr.into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

pub(crate) fn parse_route_spec(val: &Value) -> Result<RouteSpec, String> {
    if val.is_null() {
        return Ok(RouteSpec::default());
    }
    if !val.is_object() {
        return Err("Invalid route: expected object".into());
    }
    let strategy = match val["strategy"].as_str() {
        Some(s) => validate_route_strategy(s)?,
        None => "any".to_owned(),
    };
    let prefer_quota = val["preferQuota"]
        .as_bool()
        .or_else(|| val["prefer_quota"].as_bool())
        .unwrap_or(false);
    let require_capabilities =
        string_list_field(val, "requireCapabilities", Some("require_capabilities"));
    let exclude_providers = string_list_field(val, "excludeProviders", Some("exclude_providers"));
    let fallback = string_list_field(val, "fallback", None);
    Ok(RouteSpec {
        strategy,
        prefer_quota,
        require_capabilities,
        exclude_providers,
        fallback,
    })
}

/// Applies the cross-provider default for an authenticated agent request.
/// An agent delegating without a target is asking for another provider, while
/// an explicit route strategy remains authoritative.
pub(super) fn agent_route_or_default(
    raw_route: Option<&Value>,
    raw_to: Option<&str>,
    agent_initiated: bool,
) -> Option<Value> {
    let route = raw_route.filter(|v| !v.is_null());
    if !agent_initiated || raw_to.is_some_and(|to| !to.trim().is_empty()) {
        return route.cloned();
    }
    let mut route = route.cloned().unwrap_or_else(|| json!({}));
    if route.is_object() && route["strategy"].is_null() {
        route["strategy"] = json!("different_family");
    }
    Some(route)
}

/// Parses compact MCP/CLI `to` shorthand such as:
/// - `route:different_provider`
/// - `route:different_family`
/// - `route:prefer_quota`
/// - `route:different_family+prefer_quota`
/// - `route:different_provider,cap:enforcesReadOnly,fallback:codex`
pub(crate) fn parse_route_shorthand(raw: &str) -> Result<Option<RouteSpec>, String> {
    let trimmed = raw.trim();
    let Some(body) = trimmed.strip_prefix("route:") else {
        return Ok(None);
    };
    let body = body.trim();
    if body.is_empty() {
        return Err(
            "Route shorthand requires a directive (e.g. route:different_provider, route:different_family, route:prefer_quota)"
                .into(),
        );
    }
    let mut spec = RouteSpec::default();
    for tok in body
        .split(['+', ','])
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(cap) = tok.strip_prefix("cap:") {
            let cap = cap.trim();
            if cap.is_empty() {
                return Err("Empty capability name in route shorthand".into());
            }
            spec.require_capabilities.push(cap.to_owned());
        } else if let Some(excl) = tok.strip_prefix("exclude:") {
            let excl = excl.trim();
            if !excl.is_empty() {
                spec.exclude_providers.push(excl.to_owned());
            }
        } else if let Some(fb) = tok.strip_prefix("fallback:") {
            let fb = fb.trim();
            if !fb.is_empty() {
                spec.fallback.push(fb.to_owned());
            }
        } else {
            match tok {
                "different_provider" | "different_family" | "any" => {
                    spec.strategy = tok.to_owned();
                }
                "prefer_quota" | "quota" => {
                    spec.prefer_quota = true;
                }
                other => {
                    return Err(format!("Unsupported route shorthand token '{other}'"));
                }
            }
        }
    }
    Ok(Some(spec))
}

pub(super) fn merge_route_specs(mut base: RouteSpec, extra: &Value) -> Result<RouteSpec, String> {
    if extra.is_null() {
        return Ok(base);
    }
    let parsed = parse_route_spec(extra)?;
    if extra["strategy"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty())
    {
        base.strategy = parsed.strategy;
    }
    if parsed.prefer_quota {
        base.prefer_quota = true;
    }
    for cap in parsed.require_capabilities {
        if !base.require_capabilities.contains(&cap) {
            base.require_capabilities.push(cap);
        }
    }
    for excl in parsed.exclude_providers {
        if !base.exclude_providers.contains(&excl) {
            base.exclude_providers.push(excl);
        }
    }
    for fb in parsed.fallback {
        if !base.fallback.contains(&fb) {
            base.fallback.push(fb);
        }
    }
    Ok(base)
}

/// Minimum remaining quota percentage across all cached usage windows (`0.0..=100.0`).
pub(super) fn min_remaining_quota_pct(quota: &Value) -> Option<f64> {
    let windows = quota["windows"].as_array()?;
    let mut min_rem: Option<f64> = None;
    for w in windows {
        if let Some(used) = w["usedPct"].as_f64().filter(|v| v.is_finite()) {
            let rem = (100.0 - used).clamp(0.0, 100.0);
            min_rem = Some(match min_rem {
                Some(cur) => cur.min(rem),
                None => rem,
            });
        }
    }
    min_rem
}

pub(super) fn resolve_explicit_fallbacks(
    config: &Value,
    entries: &[Value],
    fallbacks: &[String],
) -> Option<(String, &'static str, String, Option<String>, String)> {
    for fb_spec in fallbacks {
        let Ok((prov, family, model)) = resolve_target_with_entries(config, entries, fb_spec)
        else {
            continue;
        };
        let Some(entry) = entries
            .iter()
            .find(|e| e["provider"].as_str() == Some(prov.as_str()))
        else {
            continue;
        };
        if entry["enabled"] == false
            || entry["status"] != "ready"
            || entry["allowAutoRoute"] == false
        {
            continue;
        }
        let label = provider_display_label(entry, &prov);
        return Some((prov, family, label, model, fb_spec.clone()));
    }
    None
}

/// Pure, deterministic Meta-Router with injectable quota lookup for testing.
///
/// - Zero hardcoded vendor or model names: discovers all enabled ready entries
///   from `provider::snapshot(config)` (including custom `extends` accounts).
/// - Prefers signed-in candidates over unsigned candidates.
/// - When `prefer_quota` is true, ranks by highest minimum remaining percentage
///   across windows; providers without cached quota rank neutrally at 50% so
///   they are neither penalized behind exhausted accounts nor preferred over
///   verified high-headroom accounts.
/// - NEVER silently falls back unless `route_spec.fallback` is explicitly set.
pub(crate) fn resolve_route_with_quota<F>(
    config: &Value,
    caller_provider: Option<&str>,
    route_spec: &RouteSpec,
    quota_of: F,
) -> Result<RouteResolution, String>
where
    F: Fn(&str) -> Option<Value>,
{
    let entries = snapshot_entries(config);
    resolve_route_among(config, &entries, caller_provider, route_spec, quota_of)
}

fn snapshot_entries(config: &Value) -> Vec<Value> {
    provider::snapshot(config)["entries"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

fn resolve_route_among<F>(
    config: &Value,
    entries: &[Value],
    caller_provider: Option<&str>,
    route_spec: &RouteSpec,
    quota_of: F,
) -> Result<RouteResolution, String>
where
    F: Fn(&str) -> Option<Value>,
{
    let strategy = validate_route_strategy(&route_spec.strategy)?;
    let caller_prov = caller_provider.map(str::trim).filter(|s| !s.is_empty());
    let caller_family = caller_prov.and_then(|cp| provider::family(cp, &config["providers"][cp]));

    let mut candidates: Vec<RouteCandidate> = Vec::new();
    for entry in entries {
        let Some(prov) = entry["provider"].as_str() else {
            continue;
        };
        let Some(fam) = provider::family(prov, &config["providers"][prov]) else {
            continue;
        };
        let label = provider_display_label(entry, prov);
        let model = pick_entry_model(entry, None);
        let signed_in = entry["signedIn"] == true;
        let enabled = entry["enabled"] != false;
        let ready = entry["status"] == "ready";
        let remaining_quota_pct = if enabled && ready {
            quota_of(prov).as_ref().and_then(min_remaining_quota_pct)
        } else {
            None
        };

        let excluded_reason = if !enabled {
            Some("disabled".to_owned())
        } else if !ready {
            Some("unavailable".to_owned())
        } else if entry["allowAutoRoute"] == false {
            Some("excluded from auto-routing".to_owned())
        } else if route_spec.exclude_providers.iter().any(|ex| ex == prov) {
            Some("excluded".to_owned())
        } else if strategy == "different_provider" && caller_prov == Some(prov) {
            Some("same provider as caller".to_owned())
        } else if strategy == "different_family"
            && (caller_family == Some(fam) || caller_prov == Some(prov))
        {
            Some("same family as caller".to_owned())
        } else {
            let caps = &entry["capabilities"];
            let missing: Vec<&str> = route_spec
                .require_capabilities
                .iter()
                .map(String::as_str)
                .filter(|cap| caps[*cap] != true)
                .collect();
            if !missing.is_empty() {
                Some(format!("missing capability: {}", missing.join(", ")))
            } else {
                None
            }
        };

        candidates.push(RouteCandidate {
            provider: prov.to_owned(),
            family: fam,
            label,
            model,
            signed_in,
            remaining_quota_pct,
            eligible: excluded_reason.is_none(),
            excluded_reason,
        });
    }

    let best_idx = candidates
        .iter()
        .enumerate()
        .filter(|(_, c)| c.eligible)
        .max_by(|(_, a), (_, b)| {
            let signed_cmp = a.signed_in.cmp(&b.signed_in);
            if signed_cmp != std::cmp::Ordering::Equal {
                return signed_cmp;
            }
            if route_spec.prefer_quota {
                // Neutral 50% score (5000 basis points) for providers without cached quota so
                // they are neither starved behind exhausted accounts nor ranked above high-headroom ones.
                let score_of = |c: &RouteCandidate| -> (i64, u8) {
                    match c.remaining_quota_pct {
                        Some(pct) => ((pct * 100.0).round() as i64, 1),
                        None => (5_000, 0),
                    }
                };
                let quota_cmp = score_of(a).cmp(&score_of(b));
                if quota_cmp != std::cmp::Ordering::Equal {
                    return quota_cmp;
                }
            }
            // Deterministic tiebreaker: lexicographically first provider id wins.
            b.provider.cmp(&a.provider)
        })
        .map(|(idx, _)| idx);

    if let Some(idx) = best_idx {
        let winner = &candidates[idx];
        let mut parts: Vec<String> = Vec::new();
        if strategy != "any" {
            parts.push(strategy);
        }
        if route_spec.prefer_quota {
            match winner.remaining_quota_pct {
                Some(pct) => {
                    parts.push(format!("highest remaining quota ({}%)", pct.round() as i64))
                }
                None => parts.push("neutral quota (no cached usage)".to_owned()),
            }
        }
        if !route_spec.require_capabilities.is_empty() {
            parts.push(format!(
                "requires {}",
                route_spec.require_capabilities.join(", ")
            ));
        }
        if parts.is_empty() {
            parts.push(if winner.signed_in {
                "ready · signed in".to_owned()
            } else {
                "ready".to_owned()
            });
        }
        return Ok(RouteResolution {
            provider: winner.provider.clone(),
            family: winner.family,
            label: winner.label.clone(),
            model: winner.model.clone(),
            reason: parts.join(" · "),
            used_fallback: false,
            candidates,
        });
    }

    // Opt-in ONLY fallback: never silently degrade when `fallback` is empty.
    if !route_spec.fallback.is_empty() {
        if let Some((prov, family, label, model, fb_spec)) =
            resolve_explicit_fallbacks(config, entries, &route_spec.fallback)
        {
            return Ok(RouteResolution {
                provider: prov,
                family,
                label,
                model,
                reason: format!("fallback ({fb_spec}) · no primary route match"),
                used_fallback: true,
                candidates,
            });
        }
        return Err(format!(
            "No ready provider matched route (strategy='{strategy}') and all explicit fallbacks ({}) were unavailable",
            route_spec.fallback.join(", ")
        ));
    }

    let ready_names: Vec<&str> = entries
        .iter()
        .filter(|e| e["enabled"] != false && e["status"] == "ready")
        .filter_map(|e| e["provider"].as_str())
        .collect();
    Err(format!(
        "No ready provider matched route (strategy='{strategy}'{}). Ready providers: {}",
        if route_spec.require_capabilities.is_empty() {
            String::new()
        } else {
            format!(
                ", requireCapabilities=[{}]",
                route_spec.require_capabilities.join(", ")
            )
        },
        if ready_names.is_empty() {
            "none".to_owned()
        } else {
            ready_names.join(", ")
        }
    ))
}

/// Pure, deterministic Meta-Router wired to `account::cached_quota`.
pub(crate) fn resolve_route(
    config: &Value,
    caller_provider: Option<&str>,
    route_spec: &Value,
) -> Result<RouteResolution, String> {
    let parsed = parse_route_spec(route_spec)?;
    resolve_route_with_quota(
        config,
        caller_provider,
        &parsed,
        crate::account::cached_quota,
    )
}

/// Resolves an explicit `to`, a `route:...` shorthand, a `route` object, or
/// `to` + opt-in `route.fallback`. When `agent_initiated` (an agent's own token),
/// a manual-only account (`allowAutoRoute: false`) is refused however it was named.
/// Returns `(provider, family, label, model, route_reason, used_fallback, candidates)`.
pub(super) fn resolve_target_or_route_with_quota<F>(
    config: &Value,
    caller_provider: Option<&str>,
    to: Option<&str>,
    route_val: Option<&Value>,
    agent_initiated: bool,
    quota_of: F,
) -> Result<
    (
        String,
        &'static str,
        String,
        Option<String>,
        Option<String>,
        bool,
        Vec<RouteCandidate>,
    ),
    String,
>
where
    F: Fn(&str) -> Option<Value>,
{
    let entries = snapshot_entries(config);
    let resolved =
        resolve_target_or_route_any(config, &entries, caller_provider, to, route_val, quota_of)?;
    if agent_initiated && config["providers"][&resolved.0]["allowAutoRoute"] == false {
        return Err(TargetRefusal::ManualOnly {
            provider: resolved.0,
        }
        .into_message());
    }
    Ok(resolved)
}

pub(super) fn resolve_target_or_route_any<F>(
    config: &Value,
    entries: &[Value],
    caller_provider: Option<&str>,
    to: Option<&str>,
    route_val: Option<&Value>,
    quota_of: F,
) -> Result<
    (
        String,
        &'static str,
        String,
        Option<String>,
        Option<String>,
        bool,
        Vec<RouteCandidate>,
    ),
    String,
>
where
    F: Fn(&str) -> Option<Value>,
{
    let trimmed_to = to.map(str::trim).filter(|s| !s.is_empty());
    let route_obj = route_val.filter(|v| !v.is_null());

    // 1. Compact `route:...` shorthand in `to` (optionally merged with `route` object).
    if let Some(spec_str) = trimmed_to
        && let Some(shorthand) = parse_route_shorthand(spec_str)?
    {
        let merged = match route_obj {
            Some(v) => merge_route_specs(shorthand, v)?,
            None => shorthand,
        };
        let res = resolve_route_among(config, entries, caller_provider, &merged, quota_of)?;
        return Ok((
            res.provider,
            res.family,
            res.label,
            res.model,
            Some(res.reason),
            res.used_fallback,
            res.candidates,
        ));
    }

    // 2. Pure declarative `route` (no explicit `to`).
    if trimmed_to.is_none()
        && let Some(v) = route_obj
    {
        let parsed = parse_route_spec(v)?;
        let res = resolve_route_among(config, entries, caller_provider, &parsed, quota_of)?;
        return Ok((
            res.provider,
            res.family,
            res.label,
            res.model,
            Some(res.reason),
            res.used_fallback,
            res.candidates,
        ));
    }

    // 3. Explicit `to`, optionally paired with opt-in `route.fallback`.
    let explicit_spec = trimmed_to
        .or_else(|| caller_provider.map(str::trim).filter(|s| !s.is_empty()))
        .ok_or_else(|| "Target provider or route is required".to_owned())?;
    let fallbacks = match route_obj {
        Some(v) => parse_route_spec(v)?.fallback,
        None => Vec::new(),
    };
    if fallbacks.is_empty() {
        let (prov, family, model) = resolve_target_with_entries(config, entries, explicit_spec)
            .map_err(TargetRefusal::into_message)?;
        let entry = entries
            .iter()
            .find(|e| e["provider"].as_str() == Some(prov.as_str()))
            .cloned()
            .unwrap_or(Value::Null);
        let label = provider_display_label(&entry, &prov);
        return Ok((prov, family, label, model, None, false, Vec::new()));
    }

    let primary_ready = match resolve_target_with_entries(config, entries, explicit_spec) {
        Ok((prov, family, model)) => {
            let entry = entries
                .iter()
                .find(|e| e["provider"].as_str() == Some(prov.as_str()));
            if let Some(entry) = entry
                && entry["enabled"] != false
                && entry["status"] == "ready"
            {
                let label = provider_display_label(entry, &prov);
                Some((prov, family, label, model))
            } else {
                None
            }
        }
        Err(_) => None,
    };

    if let Some((prov, family, label, model)) = primary_ready {
        return Ok((prov, family, label, model, None, false, Vec::new()));
    }

    if let Some((prov, family, label, model, fb_spec)) =
        resolve_explicit_fallbacks(config, entries, &fallbacks)
    {
        return Ok((
            prov,
            family,
            label,
            model,
            Some(format!(
                "fallback ({fb_spec}) · primary '{explicit_spec}' unavailable"
            )),
            true,
            Vec::new(),
        ));
    }

    Err(TargetRefusal::FallbacksExhausted {
        spec: explicit_spec.to_owned(),
        fallbacks,
    }
    .into_message())
}
