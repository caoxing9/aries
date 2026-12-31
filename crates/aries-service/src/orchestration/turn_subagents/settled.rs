use super::matcher::{
    NativeSub, NativeToolObservation, TurnEvidence, WorkerObsSource, count_legacy_delivery_labels,
    resolve_legacy_worker_uniquely, resolve_native_tool_matches,
};
use super::model::{
    TurnSubagent, TurnSubagentKind, TurnSubagentStatus, clean_model_id, extract_diff_stat,
    is_worker_of, native_origin, native_role_key, native_subagent_subtitle, non_empty,
    non_empty_str, norm_str, normalize_terminal_status, to_terminal_status,
    worker_execution_reason, worker_origin, worker_role_key, worker_status,
};
use crate::state::State;
use serde_json::Value;
use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
};

struct WorkerAcc<'a> {
    key: String,
    worker_id: String,
    live_agent: Option<(&'a str, &'a Value)>,
    label: String,
    provider: String,
    model: Option<String>,
    role: Option<String>,
    snapshot_status: Option<String>,
    snapshot_diff: Option<(u64, u64)>,
    snapshot_error: Option<String>,
    has_snapshot_outcome: bool,
    saw_delivery_or_non_send: bool,
    from_tool: bool,
    from_delivery: bool,
    first_seen_order: u32,
}

pub(super) struct SettledTurnContext<'a> {
    pub state: &'a State,
    pub parent_id: &'a str,
    pub parent_provider: &'a str,
    pub workers: &'a [(&'a str, &'a Value)],
    pub workers_by_id: &'a HashMap<&'a str, &'a Value>,
    pub subagents: &'a [NativeSub<'a>],
    pub sub_by_id: &'a HashMap<&'a str, usize>,
    pub seq_map: &'a HashMap<String, u32>,
    pub active_child_keys: &'a HashSet<String>,
    pub live_dock_child_keys: &'a HashSet<String>,
    pub last_turn_child_keys: &'a HashSet<String>,
    pub last_turn_index_for_worker: &'a HashMap<String, usize>,
}

fn push_native_fallback(
    out: &mut Vec<TurnSubagent>,
    key: String,
    obs: &NativeToolObservation,
    parent_provider: &str,
) {
    let title = non_empty_str(&obs.summary)
        .or_else(|| non_empty_str(&obs.name))
        .unwrap_or("Sub-agent")
        .to_owned();
    out.push(TurnSubagent {
        key,
        kind: TurnSubagentKind::Native,
        child_id: None,
        seq: None,
        status: normalize_terminal_status(Some(&obs.status)),
        origin: native_origin(obs.is_swarm),
        title,
        provider: parent_provider.to_owned(),
        model: None,
        role: Some(native_role_key(obs.is_swarm).to_owned()),
        agent_role_name: None,
        detail: None,
        additions: None,
        deletions: None,
        clickable: false,
        first_seen_order: obs.order,
    });
}

fn accumulate_workers<'a>(ctx: &SettledTurnContext<'a>, turn: &TurnEvidence) -> Vec<WorkerAcc<'a>> {
    let mut worker_accs: Vec<WorkerAcc<'a>> = Vec::new();
    let mut by_worker_key: HashMap<String, usize> = HashMap::new();
    let legacy_counts = count_legacy_delivery_labels(&turn.worker_observations);
    let mut unmatched_ord: usize = 0;

    for obs in &turn.worker_observations {
        let live_agent = if !obs.worker_id.is_empty() {
            ctx.workers_by_id
                .get_key_value(obs.worker_id.as_str())
                .map(|(&k, &v)| (k, v))
        } else if obs.source == WorkerObsSource::Delivery {
            resolve_legacy_worker_uniquely(obs, ctx.workers, &legacy_counts)
        } else {
            None
        };

        if obs.source == WorkerObsSource::Tool
            && obs.source_action.as_deref() == Some("send")
            && live_agent.is_none()
        {
            continue;
        }

        let dedup_key = if !obs.worker_id.is_empty() {
            Some(format!("w:{}", obs.worker_id))
        } else {
            live_agent.map(|(wid, _)| format!("w:{wid}"))
        };

        let mut existing_idx = dedup_key
            .as_deref()
            .and_then(|k| by_worker_key.get(k).copied());
        if existing_idx.is_none() && live_agent.is_none() {
            let n_label = norm_str(&obs.label);
            let n_prov = norm_str(&obs.provider);
            if !n_label.is_empty()
                && obs.worker_id.is_empty()
                && obs.source == WorkerObsSource::Delivery
            {
                let matches: Vec<usize> = worker_accs
                    .iter()
                    .enumerate()
                    .filter_map(|(idx, a)| {
                        (a.from_tool
                            && !a.from_delivery
                            && norm_str(&a.label) == n_label
                            && (n_prov.is_empty() || norm_str(&a.provider) == n_prov))
                            .then_some(idx)
                    })
                    .collect();
                if matches.len() == 1 {
                    existing_idx = Some(matches[0]);
                }
            } else if !n_label.is_empty()
                && !obs.worker_id.is_empty()
                && obs.source == WorkerObsSource::Tool
            {
                let matches: Vec<usize> = worker_accs
                    .iter()
                    .enumerate()
                    .filter_map(|(idx, a)| {
                        (a.worker_id.is_empty()
                            && a.from_delivery
                            && !a.from_tool
                            && norm_str(&a.label) == n_label
                            && (n_prov.is_empty() || norm_str(&a.provider) == n_prov))
                            .then_some(idx)
                    })
                    .collect();
                if matches.len() == 1 {
                    let idx = matches[0];
                    let upgraded_key = dedup_key.clone().unwrap();
                    worker_accs[idx].worker_id = obs.worker_id.clone();
                    worker_accs[idx].key = upgraded_key.clone();
                    by_worker_key.insert(upgraded_key, idx);
                    existing_idx = Some(idx);
                }
            }
        }

        if let Some(idx) = existing_idx {
            let prev = &mut worker_accs[idx];
            if prev.live_agent.is_none() && live_agent.is_some() {
                prev.live_agent = live_agent;
            }
            if !obs.label.is_empty() {
                prev.label = obs.label.clone();
            }
            if !obs.provider.is_empty() {
                prev.provider = obs.provider.clone();
            }
            if obs.model.is_some() {
                prev.model = obs.model.clone();
            }
            if obs.role.is_some() {
                prev.role = obs.role.clone();
            }
            if obs.diff_stat.is_some() {
                prev.snapshot_diff = obs.diff_stat;
            }
            if obs.has_outcome
                && let Some(status) = obs.status.as_deref()
            {
                prev.snapshot_status = Some(status.to_owned());
                prev.has_snapshot_outcome = true;
                let norm_out = normalize_terminal_status(Some(status));
                if matches!(
                    norm_out,
                    TurnSubagentStatus::Failed | TurnSubagentStatus::Interrupted
                ) {
                    if obs.error.is_some() {
                        prev.snapshot_error = obs.error.clone();
                    }
                } else {
                    prev.snapshot_error = None;
                }
            } else if obs.error.is_some() && prev.snapshot_error.is_none() {
                prev.snapshot_error = obs.error.clone();
            }
            if obs.source == WorkerObsSource::Delivery
                || obs.source_action.as_deref() != Some("send")
            {
                prev.saw_delivery_or_non_send = true;
            }
            if obs.source == WorkerObsSource::Tool {
                prev.from_tool = true;
            }
            if obs.source == WorkerObsSource::Delivery {
                prev.from_delivery = true;
            }
            continue;
        }

        let resolved_key = dedup_key.unwrap_or_else(|| {
            let k = format!("u:w:{}:{unmatched_ord}", turn.turn_index);
            unmatched_ord += 1;
            k
        });
        let acc = WorkerAcc {
            key: resolved_key.clone(),
            worker_id: if !obs.worker_id.is_empty() {
                obs.worker_id.clone()
            } else {
                live_agent.map(|(id, _)| id.to_owned()).unwrap_or_default()
            },
            live_agent,
            label: non_empty_str(&obs.label)
                .or_else(|| live_agent.and_then(|(_, a)| non_empty(&a["lineage"]["label"])))
                .or_else(|| live_agent.and_then(|(_, a)| non_empty(&a["title"])))
                .unwrap_or("")
                .to_owned(),
            provider: non_empty_str(&obs.provider)
                .or_else(|| live_agent.and_then(|(_, a)| non_empty(&a["provider"])))
                .unwrap_or("")
                .to_owned(),
            model: obs.model.clone().or_else(|| {
                live_agent.and_then(|(_, a)| non_empty(&a["model"]).map(str::to_owned))
            }),
            role: obs.role.clone().or_else(|| {
                live_agent.and_then(|(_, a)| {
                    a.pointer("/lineage/role")
                        .and_then(non_empty)
                        .map(str::to_owned)
                })
            }),
            snapshot_status: obs.has_outcome.then(|| obs.status.clone()).flatten(),
            snapshot_diff: obs.diff_stat,
            snapshot_error: obs.error.clone(),
            has_snapshot_outcome: obs.has_outcome,
            saw_delivery_or_non_send: obs.source == WorkerObsSource::Delivery
                || obs.source_action.as_deref() != Some("send"),
            from_tool: obs.source == WorkerObsSource::Tool,
            from_delivery: obs.source == WorkerObsSource::Delivery,
            first_seen_order: obs.order,
        };
        by_worker_key.insert(resolved_key, worker_accs.len());
        worker_accs.push(acc);
    }
    worker_accs
}

fn emit_worker_entries(
    ctx: &SettledTurnContext<'_>,
    turn_index: usize,
    is_last_turn: bool,
    worker_accs: Vec<WorkerAcc<'_>>,
    out: &mut Vec<TurnSubagent>,
) {
    for acc in worker_accs {
        if !acc.saw_delivery_or_non_send && acc.live_agent.is_none() {
            continue;
        }
        let target_id = acc.live_agent.map(|(id, _)| id);
        let w_key = target_id.map(|id| format!("w:{id}"));
        let live_out = acc.live_agent.map(|(_, a)| worker_status(a));
        let live_is_active = w_key.as_deref().is_some_and(|k| {
            ctx.active_child_keys.contains(k) || ctx.live_dock_child_keys.contains(k)
        }) || matches!(
            live_out,
            Some(TurnSubagentStatus::Running | TurnSubagentStatus::Waiting)
        );
        if !acc.has_snapshot_outcome && live_is_active {
            continue;
        }
        let status = if acc.has_snapshot_outcome {
            normalize_terminal_status(acc.snapshot_status.as_deref())
        } else {
            live_out
                .map(to_terminal_status)
                .unwrap_or(TurnSubagentStatus::Completed)
        };
        let reused_in_later_turn = !is_last_turn
            && target_id.is_some_and(|tid| {
                let wk = w_key.as_deref().unwrap_or("");
                ctx.active_child_keys.contains(wk)
                    || ctx.live_dock_child_keys.contains(wk)
                    || ctx.last_turn_child_keys.contains(wk)
                    || ctx
                        .last_turn_index_for_worker
                        .get(tid)
                        .is_some_and(|&last_idx| last_idx > turn_index)
                    || (acc.has_snapshot_outcome
                        && live_out.is_some_and(|lo| to_terminal_status(lo) != status))
            });
        let allow_live_detail_fallback = !(acc.has_snapshot_outcome && reused_in_later_turn);
        let prov_id = non_empty_str(&acc.provider)
            .or_else(|| acc.live_agent.and_then(|(_, a)| non_empty(&a["provider"])))
            .unwrap_or("");
        let raw_model = acc
            .model
            .as_deref()
            .or_else(|| acc.live_agent.and_then(|(_, a)| non_empty(&a["model"])));
        let role_source = acc.live_agent.map(|(_, agent)| agent).or_else(|| {
            ctx.state.agents.get(&acc.worker_id).filter(|agent| {
                !agent["archivedAt"].is_null() && is_worker_of(agent, ctx.parent_id)
            })
        });
        let role_raw = acc.role.as_deref().or_else(|| {
            role_source.and_then(|agent| agent.pointer("/lineage/role").and_then(Value::as_str))
        });
        let seq = w_key.as_deref().and_then(|k| ctx.seq_map.get(k).copied());
        let title = non_empty_str(&acc.label)
            .or_else(|| {
                acc.live_agent
                    .and_then(|(_, a)| non_empty(&a["lineage"]["label"]))
            })
            .or_else(|| acc.live_agent.and_then(|(_, a)| non_empty(&a["title"])))
            .or_else(|| (!prov_id.is_empty()).then_some(prov_id))
            .unwrap_or("Sub-agent");
        let diff = acc.snapshot_diff.or_else(|| {
            allow_live_detail_fallback
                .then(|| {
                    acc.live_agent
                        .and_then(|(_, a)| extract_diff_stat(&a["lineage"]["diffStat"]))
                })
                .flatten()
        });
        let detail = if matches!(
            status,
            TurnSubagentStatus::Failed | TurnSubagentStatus::Interrupted
        ) {
            acc.snapshot_error.or_else(|| {
                allow_live_detail_fallback
                    .then(|| acc.live_agent.and_then(|(_, a)| worker_execution_reason(a)))
                    .flatten()
            })
        } else {
            None
        };
        out.push(TurnSubagent {
            key: acc.key,
            kind: TurnSubagentKind::Worker,
            child_id: target_id.map(str::to_owned),
            seq,
            status,
            origin: worker_origin(prov_id, role_raw, ctx.parent_provider),
            title: title.to_owned(),
            provider: prov_id.to_owned(),
            model: raw_model.and_then(clean_model_id),
            role: Some(worker_role_key(role_raw).to_owned()),
            agent_role_name: role_source
                .and_then(|agent| non_empty(&agent["agentRoleName"]))
                .map(str::to_owned),
            detail,
            additions: diff.map(|d| d.0),
            deletions: diff.map(|d| d.1),
            clickable: target_id.is_some(),
            first_seen_order: acc.first_seen_order,
        });
    }
}

fn emit_native_entries(
    ctx: &SettledTurnContext<'_>,
    turn: &TurnEvidence,
    out: &mut Vec<TurnSubagent>,
) {
    let mut claimed_subs: HashSet<String> = HashSet::new();
    let mut claimed_fallback_explicit_ids: HashSet<String> = HashSet::new();
    let push_missing_explicit =
        |out: &mut Vec<TurnSubagent>,
         obs: &NativeToolObservation,
         claimed_subs: &HashSet<String>,
         claimed_fallback: &mut HashSet<String>| {
            for sub_id in &obs.explicit_sub_ids {
                if ctx.sub_by_id.contains_key(sub_id.as_str())
                    || claimed_subs.contains(sub_id)
                    || !claimed_fallback.insert(sub_id.clone())
                {
                    continue;
                }
                push_native_fallback(
                    out,
                    format!("u:n:{}:{sub_id}", turn.turn_index),
                    obs,
                    ctx.parent_provider,
                );
            }
        };

    for obs in &turn.native_observations {
        let resolved =
            resolve_native_tool_matches(obs, ctx.subagents, ctx.sub_by_id, &claimed_subs);
        if !resolved.matched.is_empty() {
            for idx in resolved.matched {
                let sub = &ctx.subagents[idx];
                if !claimed_subs.insert(sub.id.to_owned()) {
                    continue;
                }
                let n_key = format!("n:{}", sub.id);
                if ctx.active_child_keys.contains(&n_key)
                    || ctx.live_dock_child_keys.contains(&n_key)
                    || matches!(
                        sub.status,
                        TurnSubagentStatus::Running | TurnSubagentStatus::Waiting
                    )
                {
                    continue;
                }
                let title = non_empty_str(sub.title)
                    .or_else(|| non_empty_str(&obs.summary))
                    .or_else(|| non_empty_str(&obs.name))
                    .unwrap_or("Sub-agent");
                out.push(TurnSubagent {
                    key: n_key.clone(),
                    kind: TurnSubagentKind::Native,
                    child_id: Some(sub.id.to_owned()),
                    seq: ctx.seq_map.get(&n_key).copied(),
                    status: to_terminal_status(sub.status),
                    origin: native_origin(sub.swarm),
                    title: title.to_owned(),
                    provider: ctx.parent_provider.to_owned(),
                    model: sub.model.and_then(clean_model_id),
                    role: Some(native_role_key(sub.swarm).to_owned()),
                    agent_role_name: None,
                    detail: native_subagent_subtitle(sub.title, sub.subtitle, sub.swarm),
                    additions: None,
                    deletions: None,
                    clickable: true,
                    first_seen_order: obs.order,
                });
            }
            if !obs.explicit_sub_ids.is_empty() {
                push_missing_explicit(out, obs, &claimed_subs, &mut claimed_fallback_explicit_ids);
            }
            continue;
        }
        if resolved.already_claimed
            && obs
                .explicit_sub_ids
                .iter()
                .all(|sub_id| ctx.sub_by_id.contains_key(sub_id.as_str()))
        {
            continue;
        }
        if !obs.explicit_sub_ids.is_empty() {
            push_missing_explicit(out, obs, &claimed_subs, &mut claimed_fallback_explicit_ids);
            continue;
        }
        let key = if !obs.call_id.is_empty() {
            format!("u:n:{}:{}", turn.turn_index, obs.call_id)
        } else {
            format!("u:n:{}:row-{}", turn.turn_index, obs.order)
        };
        push_native_fallback(out, key, obs, ctx.parent_provider);
    }
}

pub(super) fn project_settled_turn(
    ctx: &SettledTurnContext<'_>,
    turn: &TurnEvidence,
    is_last_turn: bool,
) -> Vec<TurnSubagent> {
    let worker_accs = accumulate_workers(ctx, turn);
    let mut out = Vec::new();
    emit_worker_entries(ctx, turn.turn_index, is_last_turn, worker_accs, &mut out);
    emit_native_entries(ctx, turn, &mut out);
    out.sort_by(|a, b| match (a.seq, b.seq) {
        (Some(sa), Some(sb)) => sa
            .cmp(&sb)
            .then_with(|| a.first_seen_order.cmp(&b.first_seen_order)),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => a.first_seen_order.cmp(&b.first_seen_order),
    });
    out
}
