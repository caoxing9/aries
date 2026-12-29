use super::model::{
    CodexState, DAY_SECS, Entry, ModelRow, Price, Range, Report, Source, Stats, Tokens, Totals,
    civil, cost_of, local_day, price_of, sort_model_rows,
};
use std::{
    collections::{HashMap, HashSet},
    sync::atomic::{AtomicU64, Ordering},
};

pub(crate) const COLD_SECS: i64 = 600;

static NEXT_FILE_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct UsageBucket {
    pub(crate) day: i64,
    pub(crate) source: Source,
    pub(crate) model: String,
    pub(crate) tokens: Tokens,
    pub(crate) responses: u64,
}

#[derive(Clone, Debug)]
pub(crate) struct FileState {
    pub(crate) id: u64,
    pub(crate) size: u64,
    pub(crate) modified_ms: u64,
    pub(crate) consumed: u64,
    pub(crate) codex: CodexState,
    pub(crate) buckets: HashMap<(i64, Source, String), UsageBucket>,
    pub(crate) pending: HashMap<String, Entry>,
    pub(crate) suppressed: HashMap<String, Entry>,
}

impl FileState {
    pub(crate) fn new() -> Self {
        Self {
            id: NEXT_FILE_ID.fetch_add(1, Ordering::Relaxed),
            size: 0,
            modified_ms: 0,
            consumed: 0,
            codex: CodexState::default(),
            buckets: HashMap::new(),
            pending: HashMap::new(),
            suppressed: HashMap::new(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SeenKey {
    pub(crate) day: i64,
    pub(crate) output: u64,
    pub(crate) owner: Option<u64>,
}

pub(crate) type SeenKeys = HashMap<String, SeenKey>;

fn add_to_bucket(
    buckets: &mut HashMap<(i64, Source, String), UsageBucket>,
    day: i64,
    source: Source,
    model: &str,
    tokens: Tokens,
    responses: u64,
) {
    let key = (day, source, model.to_owned());
    let bucket = buckets.entry(key).or_insert_with(|| UsageBucket {
        day,
        source,
        model: model.to_owned(),
        tokens: Tokens::default(),
        responses: 0,
    });
    bucket.tokens.add_assign(tokens);
    bucket.responses += responses;
}

fn apply_output_delta(
    buckets: &mut HashMap<(i64, Source, String), UsageBucket>,
    prev: &mut SeenKey,
    entry: &Entry,
) {
    if entry.tokens.output > prev.output {
        let delta = entry.tokens.output - prev.output;
        add_to_bucket(
            buckets,
            prev.day,
            entry.source,
            &entry.model,
            Tokens {
                output: delta,
                ..Default::default()
            },
            0,
        );
        prev.output = entry.tokens.output;
    }
}

fn add_bucket_to_totals(
    t: &mut Totals,
    model: &str,
    tokens: Tokens,
    responses: u64,
    live: Option<&HashMap<String, Price>>,
) {
    t.tokens.add_assign(tokens);
    t.responses += responses;
    match cost_of(model, tokens, live) {
        Some(c) => t.cost += c,
        None => t.unpriced += tokens.total(),
    }
}

fn keep_higher_output(map: &mut HashMap<String, Entry>, key: String, entry: Entry) {
    match map.get_mut(&key) {
        Some(slot) if entry.tokens.output > slot.tokens.output => *slot = entry,
        None => {
            map.insert(key, entry);
        }
        _ => {}
    }
}

pub(crate) fn prune_seen_keys(seen: &mut SeenKeys, now: i64, offset: &dyn Fn(i64) -> i64) {
    let first_day = local_day(now, offset) - 30;
    seen.retain(|_, entry| entry.day >= first_day);
}

pub(crate) fn drop_seen_for_states(seen: &mut SeenKeys, dropped: &HashSet<u64>) {
    if dropped.is_empty() {
        return;
    }
    seen.retain(|_, entry| !entry.owner.is_some_and(|owner| dropped.contains(&owner)));
}

pub(crate) fn ingest_entry(
    state: &mut FileState,
    entry: Entry,
    oldest: i64,
    now: i64,
    offset: &dyn Fn(i64) -> i64,
    seen: Option<&mut SeenKeys>,
) {
    if entry.at < oldest || entry.at > now + DAY_SECS {
        return;
    }
    let Some(key) = entry.key.clone() else {
        add_to_bucket(
            &mut state.buckets,
            local_day(entry.at, offset),
            entry.source,
            &entry.model,
            entry.tokens,
            1,
        );
        return;
    };
    if let Some(prev) = seen.and_then(|map| map.get_mut(&key)) {
        if prev.owner == Some(state.id) {
            apply_output_delta(&mut state.buckets, prev, &entry);
        } else {
            keep_higher_output(&mut state.suppressed, key, entry);
        }
        return;
    }
    keep_higher_output(&mut state.pending, key, entry);
}

pub(crate) fn compact_state(
    state: &mut FileState,
    now: i64,
    oldest: i64,
    offset: &dyn Fn(i64) -> i64,
    mut seen: Option<&mut SeenKeys>,
) {
    let first_day = local_day(now, offset) - 30;
    state.buckets.retain(|_, bucket| bucket.day >= first_day);
    let now_ms = (now.max(0) as u64).saturating_mul(1000);
    let is_cold = state.modified_ms > 0
        && now_ms.saturating_sub(state.modified_ms) > (COLD_SECS as u64) * 1000;
    let cutoff = now - COLD_SECS;

    let suppressed = std::mem::take(&mut state.suppressed);
    for (key, entry) in suppressed {
        let day = local_day(entry.at, offset);
        if entry.at < oldest || day < first_day {
            continue;
        }
        match seen.as_deref_mut().and_then(|map| map.get_mut(&key)) {
            None => {
                if is_cold || entry.at < cutoff {
                    add_to_bucket(
                        &mut state.buckets,
                        day,
                        entry.source,
                        &entry.model,
                        entry.tokens,
                        1,
                    );
                    if let Some(map) = seen.as_deref_mut() {
                        map.insert(
                            key,
                            SeenKey {
                                day,
                                output: entry.tokens.output,
                                owner: Some(state.id),
                            },
                        );
                    }
                } else {
                    keep_higher_output(&mut state.pending, key, entry);
                }
            }
            Some(prev) if prev.owner == Some(state.id) => {
                apply_output_delta(&mut state.buckets, prev, &entry);
            }
            Some(_) => {
                state.suppressed.insert(key, entry);
            }
        }
    }

    let pending = std::mem::take(&mut state.pending);
    for (key, entry) in pending {
        if entry.at < oldest {
            continue;
        }
        if is_cold || entry.at < cutoff {
            let day = local_day(entry.at, offset);
            if day < first_day {
                continue;
            }
            match seen.as_deref_mut().and_then(|map| map.get_mut(&key)) {
                Some(prev) => {
                    if prev.owner == Some(state.id) {
                        apply_output_delta(&mut state.buckets, prev, &entry);
                    } else {
                        keep_higher_output(&mut state.suppressed, key, entry);
                    }
                }
                None => {
                    add_to_bucket(
                        &mut state.buckets,
                        day,
                        entry.source,
                        &entry.model,
                        entry.tokens,
                        1,
                    );
                    if let Some(map) = seen.as_deref_mut() {
                        map.insert(
                            key,
                            SeenKey {
                                day,
                                output: entry.tokens.output,
                                owner: Some(state.id),
                            },
                        );
                    }
                }
            }
        } else {
            state.pending.insert(key, entry);
        }
    }
}

fn dedupe_deferred<'a>(states: &[&'a FileState], keep: impl Fn(&Entry) -> bool) -> Vec<&'a Entry> {
    let mut keyed: HashMap<&'a str, &'a Entry> = HashMap::new();
    let mut consider = |entry: &'a Entry| {
        if !keep(entry) {
            return;
        }
        let Some(k) = entry.key.as_deref() else {
            return;
        };
        match keyed.get_mut(k) {
            Some(slot) if entry.tokens.output > slot.tokens.output => *slot = entry,
            None => {
                keyed.insert(k, entry);
            }
            _ => {}
        }
    };
    for state in states {
        for entry in state.pending.values() {
            consider(entry);
        }
        for entry in state.suppressed.values() {
            consider(entry);
        }
    }
    keyed.into_values().collect()
}

fn owned_in_states<'a>(
    seen: Option<&'a SeenKeys>,
    state_ids: &HashSet<u64>,
    key: Option<&str>,
) -> Option<&'a SeenKey> {
    let prev = seen?.get(key?)?;
    match prev.owner {
        None => Some(prev),
        Some(owner) if state_ids.contains(&owner) => Some(prev),
        Some(_) => None,
    }
}

pub(crate) fn aggregate_states(
    states: &[&FileState],
    now: i64,
    offset: &dyn Fn(i64) -> i64,
    seen: Option<&SeenKeys>,
    live: Option<&HashMap<String, Price>>,
) -> Report {
    let state_ids: HashSet<u64> = states.iter().map(|s| s.id).collect();
    let today = local_day(now, offset);
    let first = today - 30 + 1;
    let deferred = dedupe_deferred(states, |entry| {
        if entry.at > now + DAY_SECS {
            return false;
        }
        let prev = owned_in_states(seen, &state_ids, entry.key.as_deref());
        prev.map_or_else(|| local_day(entry.at, offset), |p| p.day) >= first
    });

    let build = |range: Range| -> Stats {
        let days = range.days();
        let from = today - (days as i64) + 1;
        let mut s = Stats {
            totals: Totals::default(),
            models: Vec::new(),
            days: vec![Totals::default(); days],
        };
        let mut models: HashMap<(Source, String), ModelRow> = HashMap::new();
        let mut apply = |day: i64, source: Source, model: &str, tokens: Tokens, responses: u64| {
            if day < from || day > today {
                return;
            }
            add_bucket_to_totals(&mut s.totals, model, tokens, responses, live);
            add_bucket_to_totals(
                &mut s.days[(day - from) as usize],
                model,
                tokens,
                responses,
                live,
            );
            let row = models
                .entry((source, model.to_owned()))
                .or_insert_with(|| ModelRow {
                    source,
                    model: model.to_owned(),
                    priced: price_of(model, live).is_some(),
                    totals: Totals::default(),
                });
            add_bucket_to_totals(&mut row.totals, model, tokens, responses, live);
        };
        for state in states {
            for b in state.buckets.values() {
                apply(b.day, b.source, &b.model, b.tokens, b.responses);
            }
        }
        for e in &deferred {
            if let Some(prev) = owned_in_states(seen, &state_ids, e.key.as_deref()) {
                if e.tokens.output > prev.output {
                    apply(
                        prev.day,
                        e.source,
                        &e.model,
                        Tokens {
                            output: e.tokens.output - prev.output,
                            ..Default::default()
                        },
                        0,
                    );
                }
            } else {
                apply(local_day(e.at, offset), e.source, &e.model, e.tokens, 1);
            }
        }
        let mut list: Vec<ModelRow> = models.into_values().collect();
        sort_model_rows(&mut list);
        s.models = list;
        s
    };

    Report {
        today: build(Range::Today),
        week: build(Range::Week),
        month: build(Range::Month),
        last_day: today,
        files: states.len(),
    }
}

pub(crate) fn month_cost_states(
    states: &[&FileState],
    now: i64,
    offset: &dyn Fn(i64) -> i64,
    seen: Option<&SeenKeys>,
    live: Option<&HashMap<String, Price>>,
) -> f64 {
    let state_ids: HashSet<u64> = states.iter().map(|s| s.id).collect();
    let today = local_day(now, offset);
    let (year, month, _) = civil(today);
    let mut total = 0.0;
    for state in states {
        for b in state.buckets.values() {
            if b.day > today + 1 {
                continue;
            }
            let (y, m, _) = civil(b.day);
            if y == year && m == month {
                total += cost_of(&b.model, b.tokens, live).unwrap_or(0.0);
            }
        }
    }
    let deferred = dedupe_deferred(states, |entry| {
        if entry.at > now + DAY_SECS {
            return false;
        }
        let prev = owned_in_states(seen, &state_ids, entry.key.as_deref());
        let (y, m, _) = civil(prev.map_or_else(|| local_day(entry.at, offset), |p| p.day));
        y == year && m == month
    });
    for e in deferred {
        if let Some(prev) = owned_in_states(seen, &state_ids, e.key.as_deref()) {
            if e.tokens.output > prev.output {
                total += cost_of(
                    &e.model,
                    Tokens {
                        output: e.tokens.output - prev.output,
                        ..Default::default()
                    },
                    live,
                )
                .unwrap_or(0.0);
            }
        } else {
            total += cost_of(&e.model, e.tokens, live).unwrap_or(0.0);
        }
    }
    total
}
