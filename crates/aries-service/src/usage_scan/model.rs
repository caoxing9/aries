use chrono::{Datelike, NaiveDate};
use serde_json::{Value, json};
use std::{
    cmp::Ordering,
    collections::HashMap,
    time::{SystemTime, UNIX_EPOCH},
};

pub(crate) const DAY_SECS: i64 = 86_400;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Source {
    Claude,
    Codex,
}

impl Source {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Tokens {
    pub(crate) input: u64,
    pub(crate) output: u64,
    pub(crate) cache_read: u64,
    pub(crate) cache_write: u64,
}

impl Tokens {
    pub(crate) fn total(self) -> u64 {
        self.input
            .saturating_add(self.output)
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write)
    }

    pub(crate) fn add_assign(&mut self, other: Self) {
        self.input = self.input.saturating_add(other.input);
        self.output = self.output.saturating_add(other.output);
        self.cache_read = self.cache_read.saturating_add(other.cache_read);
        self.cache_write = self.cache_write.saturating_add(other.cache_write);
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Totals {
    pub(crate) tokens: Tokens,
    pub(crate) cost: f64,
    pub(crate) unpriced: u64,
    pub(crate) responses: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ModelRow {
    pub(crate) source: Source,
    pub(crate) model: String,
    pub(crate) priced: bool,
    pub(crate) totals: Totals,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Stats {
    pub(crate) totals: Totals,
    pub(crate) models: Vec<ModelRow>,
    pub(crate) days: Vec<Totals>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Range {
    Today,
    Week,
    Month,
}

impl Range {
    pub(crate) fn days(self) -> usize {
        match self {
            Self::Today => 1,
            Self::Week => 7,
            Self::Month => 30,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Report {
    pub(crate) today: Stats,
    pub(crate) week: Stats,
    pub(crate) month: Stats,
    pub(crate) last_day: i64,
    pub(crate) files: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Entry {
    pub(crate) at: i64,
    pub(crate) source: Source,
    pub(crate) model: String,
    pub(crate) tokens: Tokens,
    pub(crate) key: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct CodexState {
    pub(crate) model: Option<String>,
    pub(crate) last_total: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Price {
    pub(crate) input: f64,
    pub(crate) output: f64,
    pub(crate) cache_write: f64,
    pub(crate) cache_read: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Spend {
    pub(crate) spent: f64,
    pub(crate) cap: f64,
}

const fn price(input: f64, output: f64, cache_write: f64, cache_read: f64) -> Price {
    Price {
        input,
        output,
        cache_write,
        cache_read,
    }
}

const TABLE: [(&str, Price); 24] = [
    ("claude-fable-5-2", price(8.0, 40.0, 10.0, 0.2)),
    ("claude-fable-5-1", price(10.0, 50.0, 12.5, 0.25)),
    ("claude-fable-5", price(10.0, 50.0, 12.5, 1.0)),
    ("claude-opus-5-5", price(4.0, 20.0, 5.0, 0.2)),
    ("claude-opus-5", price(5.0, 25.0, 6.25, 0.5)),
    ("claude-opus-4-8", price(5.0, 25.0, 6.25, 0.5)),
    ("claude-opus-4-7", price(5.0, 25.0, 6.25, 0.5)),
    ("claude-opus-4-6", price(5.0, 25.0, 6.25, 0.5)),
    ("claude-opus-4-5", price(5.0, 25.0, 6.25, 0.5)),
    ("claude-opus-4-1", price(15.0, 75.0, 18.75, 1.5)),
    ("claude-opus-4", price(15.0, 75.0, 18.75, 1.5)),
    ("claude-sonnet-5-5", price(2.0, 10.0, 2.5, 0.2)),
    ("claude-sonnet-5", price(2.0, 10.0, 2.5, 0.2)),
    ("claude-sonnet-4-6", price(3.0, 15.0, 3.75, 0.3)),
    ("claude-sonnet-4-5", price(3.0, 15.0, 3.75, 0.3)),
    ("claude-sonnet-4", price(3.0, 15.0, 3.75, 0.3)),
    ("claude-haiku-5-5", price(0.1, 0.5, 0.125, 0.01)),
    ("claude-haiku-4-5", price(1.0, 5.0, 1.25, 0.1)),
    ("gpt-6.1-sol", price(2.0, 10.0, 2.5, 0.1)),
    ("gpt-6-sol", price(2.0, 10.0, 2.5, 0.2)),
    ("gpt-5.6-sol", price(4.0, 20.0, 5.0, 0.4)),
    ("gpt-5", price(1.25, 10.0, 0.0, 0.125)),
    ("gpt-5-codex", price(1.25, 10.0, 0.0, 0.125)),
    ("gpt-5-mini", price(0.25, 2.0, 0.0, 0.025)),
];

const MAKERS: [&str; 8] = [
    "anthropic",
    "openai",
    "google",
    "xai",
    "deepseek",
    "moonshotai",
    "zhipuai",
    "alibaba",
];

pub(crate) fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

pub(crate) fn price_key(model: &str) -> String {
    let id = model.rsplit('/').next().unwrap_or(model).to_lowercase();
    if let Some(dash) = id.rfind('-')
        && dash > 0
    {
        let date = &id[dash + 1..];
        if date.len() == 8 && date.bytes().all(|b| b.is_ascii_digit()) {
            return id[..dash].to_owned();
        }
    }
    id
}

pub(crate) fn price_of(model: &str, live: Option<&HashMap<String, Price>>) -> Option<Price> {
    let id = price_key(model);
    if let Some(fetched) = live.and_then(|map| map.get(&id)).copied() {
        return Some(fetched);
    }
    TABLE
        .iter()
        .find(|(name, _)| *name == id)
        .map(|(_, price)| *price)
}

pub(crate) fn cost_of(
    model: &str,
    tokens: Tokens,
    live: Option<&HashMap<String, Price>>,
) -> Option<f64> {
    let price = price_of(model, live)?;
    Some(
        (tokens.input as f64 * price.input
            + tokens.output as f64 * price.output
            + tokens.cache_write as f64 * price.cache_write
            + tokens.cache_read as f64 * price.cache_read)
            / 1e6,
    )
}

pub(crate) fn parse_price_list(text: &str) -> HashMap<String, Price> {
    let mut prices = HashMap::new();
    let Ok(Value::Object(all)) = serde_json::from_str::<Value>(text) else {
        return prices;
    };
    let mut order: Vec<&str> = MAKERS
        .iter()
        .copied()
        .filter(|maker| all.contains_key(*maker))
        .collect();
    for key in all.keys() {
        if !MAKERS.contains(&key.as_str()) {
            order.push(key.as_str());
        }
    }
    for name in order {
        let Some(models) = all.get(name).and_then(|v| v["models"].as_object()) else {
            continue;
        };
        for (id, model) in models {
            let Some(cost) = model.get("cost").and_then(Value::as_object) else {
                continue;
            };
            let field = |k: &str| {
                cost.get(k)
                    .and_then(Value::as_f64)
                    .filter(|v| v.is_finite())
            };
            let (Some(input), Some(output)) = (field("input"), field("output")) else {
                continue;
            };
            if input <= 0.0 && output <= 0.0 {
                continue;
            }
            let key = price_key(id);
            prices.entry(key).or_insert(Price {
                input,
                output,
                cache_write: field("cache_write").unwrap_or(0.0),
                cache_read: field("cache_read").unwrap_or(input),
            });
        }
    }
    prices
}

fn parse_digits(bytes: &[u8]) -> Option<u32> {
    if bytes.is_empty() || !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(bytes).ok()?.parse().ok()
}

pub(crate) fn rfc3339(at: &str) -> Option<i64> {
    let b = at.as_bytes();
    if b.len() < 19
        || b[4] != b'-'
        || b[7] != b'-'
        || !matches!(b[10], b'T' | b' ')
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let year = parse_digits(&b[0..4])? as i32;
    let month = parse_digits(&b[5..7])?;
    let day = parse_digits(&b[8..10])?;
    let hour = parse_digits(&b[11..13])?;
    let minute = parse_digits(&b[14..16])?;
    let second = parse_digits(&b[17..19])?;
    let mut secs = NaiveDate::from_ymd_opt(year, month, day)?
        .and_hms_opt(hour, minute, second)?
        .and_utc()
        .timestamp();
    let mut pos = 19;
    if b.get(pos) == Some(&b'.') {
        pos += 1;
        let start = pos;
        while pos < b.len() && b[pos].is_ascii_digit() {
            pos += 1;
        }
        if pos == start {
            pos -= 1;
        }
    }
    if let Some(&zone) = b.get(pos)
        && matches!(zone, b'+' | b'-')
        && pos + 6 <= b.len()
        && b[pos + 3] == b':'
        && let (Some(zh), Some(zm)) = (
            parse_digits(&b[pos + 1..pos + 3]),
            parse_digits(&b[pos + 4..pos + 6]),
        )
    {
        let sign = if zone == b'+' { 1i64 } else { -1i64 };
        secs -= sign * (i64::from(zh) * 3600 + i64::from(zm) * 60);
    }
    Some(secs)
}

pub(crate) fn local_offset(at: i64) -> i64 {
    chrono::DateTime::from_timestamp(at, 0)
        .map(|dt| i64::from(dt.with_timezone(&chrono::Local).offset().local_minus_utc()))
        .unwrap_or(0)
}

pub(crate) fn local_day(at: i64, offset: &dyn Fn(i64) -> i64) -> i64 {
    at.saturating_add(offset(at)).div_euclid(DAY_SECS)
}

pub(crate) fn civil(days: i64) -> (i32, u32, u32) {
    let date = chrono::DateTime::from_timestamp(days.saturating_mul(DAY_SECS), 0)
        .unwrap_or(chrono::DateTime::UNIX_EPOCH)
        .date_naive();
    (date.year(), date.month(), date.day())
}

pub(crate) fn sort_model_rows(models: &mut [ModelRow]) {
    models.sort_by(|a, b| {
        b.totals
            .cost
            .partial_cmp(&a.totals.cost)
            .unwrap_or(Ordering::Equal)
            .then_with(|| b.totals.tokens.total().cmp(&a.totals.tokens.total()))
            .then_with(|| a.model.cmp(&b.model))
    });
}

fn totals_json(t: &Totals) -> Value {
    json!({
        "t": [t.tokens.input, t.tokens.output, t.tokens.cache_read, t.tokens.cache_write],
        "c": t.cost,
        "u": t.unpriced,
        "r": t.responses,
    })
}

fn stats_json(s: &Stats) -> Value {
    let models: Vec<Value> = s
        .models
        .iter()
        .map(|m| {
            json!({
                "s": m.source.as_str(),
                "m": m.model,
                "p": m.priced,
                "t": totals_json(&m.totals),
            })
        })
        .collect();
    let days: Vec<Value> = s.days.iter().map(totals_json).collect();
    json!({
        "totals": totals_json(&s.totals),
        "models": models,
        "days": days,
    })
}

pub(crate) fn report_to_json(r: &Report) -> Value {
    json!({
        "today": stats_json(&r.today),
        "week": stats_json(&r.week),
        "month": stats_json(&r.month),
        "lastDay": r.last_day,
        "files": r.files,
    })
}
