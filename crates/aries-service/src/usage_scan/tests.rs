use super::{
    caps::{data_dir_with_env, valid_target_home},
    engine::{
        FileState, SeenKeys, aggregate_states, compact_state, drop_seen_for_states, ingest_entry,
        month_cost_states, prune_seen_keys,
    },
    lines::{claude_line, codex_line, read_lines},
    local_usage,
    model::{
        CodexState, DAY_SECS, Entry, ModelRow, Price, Range, Report, Source, Stats, Tokens, Totals,
        civil, cost_of, local_day, parse_price_list, price_of, report_to_json, rfc3339,
        sort_model_rows,
    },
    prices::{read_kept_prices, save_kept_prices},
    set_space_cap, space_cap_refusal, space_limits,
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
};

fn dedupe_raw(entries: &[Entry], keep: impl Fn(&Entry) -> bool) -> Vec<Entry> {
    let mut keyed: HashMap<&str, Entry> = HashMap::new();
    let mut loose = Vec::new();
    for entry in entries {
        if !keep(entry) {
            continue;
        }
        let Some(key) = entry.key.as_deref() else {
            loose.push(entry.clone());
            continue;
        };
        match keyed.get_mut(key) {
            Some(slot) if entry.tokens.output > slot.tokens.output => *slot = entry.clone(),
            None => {
                keyed.insert(key, entry.clone());
            }
            _ => {}
        }
    }
    let mut out: Vec<Entry> = keyed.into_values().collect();
    out.extend(loose);
    out
}

fn month_cost_raw(entries: &[Entry], now: i64, offset: &dyn Fn(i64) -> i64) -> f64 {
    let (year, month, _) = civil(local_day(now, offset));
    let kept = dedupe_raw(entries, |e| {
        let (y, m, _) = civil(local_day(e.at, offset));
        y == year && m == month && e.at <= now + DAY_SECS
    });
    kept.iter()
        .map(|e| cost_of(&e.model, e.tokens, None).unwrap_or(0.0))
        .sum()
}

fn aggregate_raw(entries: &[Entry], now: i64, offset: &dyn Fn(i64) -> i64) -> Report {
    let today = local_day(now, offset);
    let first = today - 30 + 1;
    let mut kept = dedupe_raw(entries, |e| {
        e.at <= now + DAY_SECS && local_day(e.at, offset) >= first
    });
    kept.sort_by(|a, b| {
        a.at.cmp(&b.at).then_with(|| {
            a.key
                .as_deref()
                .unwrap_or("")
                .cmp(b.key.as_deref().unwrap_or(""))
        })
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
        for e in &kept {
            let day = local_day(e.at, offset);
            if day < from || day > today {
                continue;
            }
            let add = |t: &mut Totals| {
                t.tokens.add_assign(e.tokens);
                t.responses += 1;
                match cost_of(&e.model, e.tokens, None) {
                    Some(c) => t.cost += c,
                    None => t.unpriced += e.tokens.total(),
                }
            };
            add(&mut s.totals);
            add(&mut s.days[(day - from) as usize]);
            let row = models
                .entry((e.source, e.model.clone()))
                .or_insert_with(|| ModelRow {
                    source: e.source,
                    model: e.model.clone(),
                    priced: price_of(&e.model, None).is_some(),
                    totals: Totals::default(),
                });
            add(&mut row.totals);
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
        files: 0,
    }
}

fn assert_close(a: f64, b: f64, eps: f64) {
    assert!((a - b).abs() <= eps, "expected {a} ≈ {b} (eps {eps})");
}

fn mk_entry(at: i64, model: &str, output: u64, key: Option<&str>) -> Entry {
    Entry {
        at,
        source: Source::Claude,
        model: model.to_owned(),
        tokens: Tokens {
            input: 10,
            output,
            cache_read: 90,
            cache_write: 0,
        },
        key: key.map(str::to_owned),
    }
}

#[test]
fn splits_ranges_by_local_day_and_counts_a_response_once() {
    let h = 3600;
    let now = 100 * DAY_SECS + 12 * h;
    let utc8 = |_: i64| 8 * h;
    let entries = vec![
        mk_entry(now - 60, "claude-opus-5-5", 5, Some("1")),
        mk_entry(now - 59, "claude-opus-5-5", 50, Some("1")),
        mk_entry(99 * DAY_SECS + 18 * h, "claude-opus-5-5", 100, None),
        mk_entry(now - 3 * DAY_SECS, "mystery-model", 7, None),
        mk_entry(now - 40 * DAY_SECS, "claude-opus-5-5", 1, None),
    ];
    let r = aggregate_raw(&entries, now, &utc8);
    assert_eq!(r.today.totals.responses, 2);
    assert_eq!(r.today.totals.tokens.output, 150);
    assert_eq!(r.week.totals.responses, 3);
    assert_eq!(r.month.totals.responses, 3);
    assert_eq!(r.week.days.len(), 7);
    assert_eq!(r.week.days[6].tokens.output, 150);
    assert_eq!(r.week.days[3].tokens.output, 7);
    assert_eq!(r.week.totals.unpriced, 107);
    assert!(r.week.totals.cost > 0.0);
    assert_eq!(r.week.models[0].model, "claude-opus-5-5");
    assert!(!r.week.models[1].priced);

    let encoded = report_to_json(&r);
    assert_eq!(encoded["lastDay"], r.last_day);
    assert_eq!(encoded["files"], 0);
    assert_eq!(encoded["today"]["totals"]["r"], 2);
    assert_eq!(encoded["today"]["totals"]["t"], json!([20, 150, 180, 0]));
    assert_eq!(encoded["week"]["models"][0]["s"], "claude");
    assert_eq!(encoded["week"]["models"][0]["m"], "claude-opus-5-5");
    assert_eq!(encoded["week"]["models"][0]["p"], true);
    assert_eq!(encoded["week"]["models"][1]["p"], false);
    assert_eq!(encoded["week"]["days"].as_array().unwrap().len(), 7);
    assert_eq!(encoded["month"]["days"].as_array().unwrap().len(), 30);
}

#[test]
fn counts_this_calendar_month_once_for_a_space() {
    let utc = |_: i64| 0;
    let now = 1_794_830_400;
    let tokens = Tokens {
        input: 1_000_000,
        output: 0,
        cache_read: 0,
        cache_write: 0,
    };
    let mk = |at: i64, key: Option<&str>| Entry {
        at,
        source: Source::Claude,
        model: "claude-opus-5-5".into(),
        tokens,
        key: key.map(str::to_owned),
    };
    let one = cost_of("claude-opus-5-5", tokens, None).unwrap();
    assert_eq!(civil(local_day(now, &utc)), (2026, 11, 16));
    assert_eq!(civil(0), (1970, 1, 1));
    let cost = month_cost_raw(
        &[
            mk(now - DAY_SECS, Some("1")),
            mk(now - DAY_SECS, Some("1")),
            mk(now - 20 * DAY_SECS, None),
            mk(now - 2 * DAY_SECS, None),
        ],
        now,
        &utc,
    );
    assert_close(cost, 2.0 * one, 1e-9);
}

#[test]
fn reads_the_logs_of_both_agents() {
    let mk_claude = |id: &str, out: u64, req: &str| {
        json!({
            "type": "assistant",
            "requestId": req,
            "timestamp": "2026-11-10T02:00:00Z",
            "message": {
                "model": "claude-opus-5-5",
                "id": id,
                "usage": { "input_tokens": 1, "output_tokens": out }
            }
        })
        .to_string()
    };
    assert_eq!(
        claude_line(&mk_claude("a", 5, "r")).unwrap().tokens.output,
        5
    );
    assert_eq!(
        claude_line(&mk_claude("a", 5, "r")).unwrap().key,
        claude_line(&mk_claude("a", 9, "r")).unwrap().key
    );
    assert!(
        claude_line(
            r#"{"type":"assistant","message":{"model":"<synthetic>","usage":{"input_tokens":1}},"timestamp":"2026-11-10T02:00:00Z"}"#
        )
        .is_none()
    );
    assert!(claude_line(r#"not json at all, "assistant" "usage""#).is_none());

    let mut state = CodexState::default();
    assert!(
        codex_line(
            &mut state,
            &json!({ "type": "turn_context", "payload": { "model": "gpt-5-codex" } }).to_string()
        )
        .is_none()
    );
    let count = |total: u64| {
        json!({
            "type": "event_msg",
            "timestamp": "2026-11-10T02:00:00Z",
            "payload": {
                "type": "token_count",
                "info": {
                    "total_token_usage": { "total_tokens": total },
                    "last_token_usage": { "input_tokens": 100, "cached_input_tokens": 80, "output_tokens": 7 }
                }
            }
        })
        .to_string()
    };
    let e = codex_line(&mut state, &count(107)).unwrap();
    assert_eq!(e.model, "gpt-5-codex");
    assert_eq!(
        e.tokens,
        Tokens {
            input: 20,
            output: 7,
            cache_read: 80,
            cache_write: 0
        }
    );
    assert!(codex_line(&mut state, &count(107)).is_none());
    assert_eq!(
        rfc3339("2026-11-10T02:34:55.325+08:00"),
        rfc3339("2026-11-09T18:34:55Z")
    );
}

#[test]
fn prices_whole_ids_and_maker_priority_in_price_list() {
    assert_eq!(price_of("claude-opus-5-5", None).unwrap().input, 4.0);
    assert_eq!(
        price_of("claude-sonnet-4-5-20250929", None).unwrap().input,
        3.0
    );
    assert_eq!(
        price_of("anthropic/claude-haiku-4-5", None).unwrap().output,
        5.0
    );
    assert!(price_of("claude-fable-5-3", None).is_none());
    let list = parse_price_list(
        &json!({
            "reseller": { "models": { "claude-new-9": { "cost": { "input": 99, "output": 99 } } } },
            "anthropic": {
                "models": {
                    "claude-new-9": { "cost": { "input": 8, "output": 40, "cache_read": 0.2, "cache_write": 10 } },
                    "free-one": { "cost": { "input": 0, "output": 0 } }
                }
            }
        })
        .to_string(),
    );
    assert_eq!(
        list.get("claude-new-9"),
        Some(&Price {
            input: 8.0,
            output: 40.0,
            cache_write: 10.0,
            cache_read: 0.2
        })
    );
    assert!(!list.contains_key("free-one"));
}

fn collect_lines(
    path: &Path,
    from: u64,
    to: u64,
    chunk: usize,
    longest: usize,
) -> (Vec<String>, u64) {
    let mut seen = Vec::new();
    let consumed = read_lines(path, from, to, chunk, longest, |l| {
        seen.push(l.to_owned());
    })
    .unwrap();
    (seen, consumed)
}

#[test]
fn read_lines_chunks_split_lines_whole() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("log.jsonl");
    let text = "alpha\nbeta-beta\n\ngamma\n";
    fs::write(&path, text).unwrap();
    for chunk in [1, 2, 3, 5, 64] {
        assert_eq!(
            collect_lines(&path, 0, text.len() as u64, chunk, 1 << 20),
            (
                vec!["alpha".into(), "beta-beta".into(), "gamma".into()],
                text.len() as u64
            )
        );
    }
}

#[test]
fn read_lines_stops_after_last_whole_line_and_resumes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("log.jsonl");
    let text = "one\ntwo\nthr";
    fs::write(&path, text).unwrap();
    let (seen, consumed) = collect_lines(&path, 0, text.len() as u64, 3, 1 << 20);
    assert_eq!(seen, vec!["one", "two"]);
    assert_eq!(consumed, 8);
    let updated = format!("{text}ee\n");
    fs::write(&path, &updated).unwrap();
    let (seen2, consumed2) = collect_lines(&path, consumed, updated.len() as u64, 3, 1 << 20);
    assert_eq!(seen2, vec!["three"]);
    assert_eq!(consumed2, 14);
}

#[test]
fn read_lines_skips_too_long_line_and_continues() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("log.jsonl");
    let long = "x".repeat(100);
    let text = format!("a\n{long}\nb\n");
    fs::write(&path, &text).unwrap();
    for chunk in [4, 7, 200] {
        assert_eq!(
            collect_lines(&path, 0, text.len() as u64, chunk, 10),
            (vec!["a".into(), "b".into()], text.len() as u64)
        );
    }
}

#[test]
fn read_lines_keeps_multibyte_characters_split_across_chunks() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("log.jsonl");
    let text = "用量\n本机会话\n";
    fs::write(&path, text).unwrap();
    assert_eq!(
        collect_lines(&path, 0, text.len() as u64, 2, 1 << 20),
        (vec!["用量".into(), "本机会话".into()], text.len() as u64)
    );
}

#[test]
fn read_lines_handles_multi_chunk_long_lines_and_concurrent_reads() {
    let dir = tempfile::tempdir().unwrap();
    let a = "a".repeat(50_000);
    let b = "b".repeat(40_000);
    let path_a = dir.path().join("a.jsonl");
    let path_b = dir.path().join("b.jsonl");
    fs::write(&path_a, format!("{a}\nendA\n")).unwrap();
    fs::write(&path_b, format!("{b}\nendB\n")).unwrap();
    let pa = path_a.clone();
    let pb = path_b.clone();
    let len_a = (a.len() + 6) as u64;
    let len_b = (b.len() + 6) as u64;
    let t1 = std::thread::spawn(move || collect_lines(&pa, 0, len_a, 4096, 1 << 20));
    let t2 = std::thread::spawn(move || collect_lines(&pb, 0, len_b, 4096, 1 << 20));
    assert_eq!(t1.join().unwrap().0, vec![a, "endA".into()]);
    assert_eq!(t2.join().unwrap().0, vec![b, "endB".into()]);
}

#[test]
fn pbt_s15_read_lines_is_invariant_to_chunk_sizes_across_multibyte_utf8_boundaries() {
    struct Rng(u32);
    impl Rng {
        fn next_f64(&mut self) -> f64 {
            self.0 = self.0.wrapping_add(0x6d2b_79f5);
            let mut t = (self.0 ^ (self.0 >> 15)).wrapping_mul(1 | self.0);
            t = (t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t))) ^ t;
            f64::from(t ^ (t >> 14)) / 4_294_967_296.0
        }
        fn str(&mut self, alphabet: &[u8], min_len: usize, max_len: usize) -> String {
            let len = min_len + (self.next_f64() * ((max_len - min_len + 1) as f64)) as usize;
            (0..len)
                .map(|_| {
                    let idx = (self.next_f64() * (alphabet.len() as f64)) as usize;
                    alphabet[idx] as char
                })
                .collect()
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let mut rng = Rng(1500);
    let expected: Vec<String> = (0..40)
        .map(|i| {
            format!(
                r#"{{"i":{i},"txt":"hello-中文-🚀-{}"}}"#,
                rng.str(b"abc", 1, 20)
            )
        })
        .collect();
    let content = format!("{}\n", expected.join("\n"));
    let path = dir.path().join("session.jsonl");
    fs::write(&path, &content).unwrap();
    let total_bytes = content.len() as u64;
    for chunk in [1, 2, 3, 5, 7, 13, 17, 64, 256, 4096] {
        let (got, consumed) = collect_lines(&path, 0, total_bytes, chunk, 1 << 20);
        assert_eq!(consumed, total_bytes, "chunk={chunk}");
        assert_eq!(got, expected, "chunk={chunk}");
    }
}

#[test]
fn compacted_buckets_match_raw_aggregate_and_month_cost() {
    let now = 1_794_830_400;
    let oldest = now - 31 * DAY_SECS;
    let utc = |_: i64| 0;
    let mk = |at: i64, model: &str, output: u64, key: Option<&str>| Entry {
        at,
        source: Source::Claude,
        model: model.to_owned(),
        tokens: Tokens {
            input: 1000,
            output,
            cache_read: 2000,
            cache_write: 100,
        },
        key: key.map(str::to_owned),
    };
    let raw = vec![
        mk(now - 10 * DAY_SECS, "claude-opus-5-5", 10, Some("old-k1")),
        mk(
            now - 10 * DAY_SECS + 2,
            "claude-opus-5-5",
            80,
            Some("old-k1"),
        ),
        mk(
            now - 10 * DAY_SECS + 30,
            "claude-sonnet-4-6",
            40,
            Some("old-k2"),
        ),
        mk(now - 2 * DAY_SECS, "claude-opus-5-5", 120, None),
        mk(now - 2 * DAY_SECS + 10, "mystery-model", 55, None),
        mk(now - 120, "claude-opus-5-5", 20, Some("live-k1")),
        mk(now - 60, "claude-opus-5-5", 95, Some("live-k1")),
        mk(
            now - 40 * DAY_SECS,
            "claude-opus-5-5",
            999,
            Some("expired-k"),
        ),
    ];

    let mut cold = FileState::new();
    cold.modified_ms = ((now - 3600) as u64) * 1000;
    for e in &raw[..5] {
        ingest_entry(&mut cold, e.clone(), oldest, now, &utc, None);
    }
    compact_state(&mut cold, now, oldest, &utc, None);

    let mut live = FileState::new();
    live.modified_ms = (now as u64) * 1000;
    for e in &raw[5..] {
        ingest_entry(&mut live, e.clone(), oldest, now, &utc, None);
    }
    compact_state(&mut live, now, oldest, &utc, None);

    assert_eq!(cold.pending.len(), 0);
    assert_eq!(cold.buckets.len(), 4);
    assert_eq!(live.pending.len(), 1);

    let mut expected = aggregate_raw(&raw, now, &utc);
    expected.files = 2;
    let actual = aggregate_states(&[&cold, &live], now, &utc, None, None);
    assert_eq!(actual, expected);
    assert_close(
        month_cost_states(&[&cold, &live], now, &utc, None, None),
        month_cost_raw(&raw, now, &utc),
        1e-10,
    );
}

#[test]
fn dedupes_cross_file_duplicates_and_applies_output_deltas() {
    let now = 1_794_830_400;
    let oldest = now - 31 * DAY_SECS;
    let utc = |_: i64| 0;
    let mk = |at: i64, output: u64, key: &str| Entry {
        at,
        source: Source::Claude,
        model: "claude-opus-5-5".into(),
        tokens: Tokens {
            input: 1000,
            output,
            cache_read: 2000,
            cache_write: 100,
        },
        key: Some(key.to_owned()),
    };

    let e1 = mk(now - 3 * DAY_SECS, 80, "shared-1");
    let e1_dup = mk(now - 3 * DAY_SECS, 80, "shared-1");
    let e1_more = mk(now - 3 * DAY_SECS + 5, 120, "shared-1");
    let e2_base = mk(now - 2 * DAY_SECS, 50, "shared-2");
    let e2_pending_higher = mk(now - 2 * DAY_SECS + 30, 90, "shared-2");
    let e3_base = mk(now - 2 * DAY_SECS, 70, "shared-3");
    let e3_pending_lower = mk(now - 2 * DAY_SECS + 10, 40, "shared-3");
    let raw = vec![
        e1.clone(),
        e1_dup.clone(),
        e1_more.clone(),
        e2_base.clone(),
        e2_pending_higher.clone(),
        e3_base.clone(),
        e3_pending_lower.clone(),
    ];

    let mut seen = SeenKeys::new();
    let mut file_a = FileState::new();
    file_a.modified_ms = ((now - 3600) as u64) * 1000;
    ingest_entry(&mut file_a, e1, oldest, now, &utc, Some(&mut seen));
    ingest_entry(&mut file_a, e2_base, oldest, now, &utc, Some(&mut seen));
    ingest_entry(&mut file_a, e3_base, oldest, now, &utc, Some(&mut seen));
    compact_state(&mut file_a, now, oldest, &utc, Some(&mut seen));

    let mut file_b = FileState::new();
    file_b.modified_ms = ((now - 3600) as u64) * 1000;
    ingest_entry(&mut file_b, e1_dup, oldest, now, &utc, Some(&mut seen));
    ingest_entry(&mut file_b, e1_more, oldest, now, &utc, Some(&mut seen));
    compact_state(&mut file_b, now, oldest, &utc, Some(&mut seen));

    let mut file_c = FileState::new();
    file_c.modified_ms = (now as u64) * 1000;
    file_c
        .pending
        .insert(e2_pending_higher.key.clone().unwrap(), e2_pending_higher);
    file_c
        .pending
        .insert(e3_pending_lower.key.clone().unwrap(), e3_pending_lower);

    let expected = aggregate_raw(&raw, now, &utc);
    let before = aggregate_states(&[&file_a, &file_b, &file_c], now, &utc, Some(&seen), None);
    assert_eq!(before.month.totals.tokens, expected.month.totals.tokens);
    assert_eq!(before.month.totals.responses, 3);
    assert_close(before.month.totals.cost, expected.month.totals.cost, 1e-10);
    assert_eq!(before.week.totals.tokens, expected.week.totals.tokens);
    assert_eq!(before.week.totals.responses, 3);
    assert_close(before.week.totals.cost, expected.week.totals.cost, 1e-10);
    assert_close(
        month_cost_states(&[&file_a, &file_b, &file_c], now, &utc, Some(&seen), None),
        month_cost_raw(&raw, now, &utc),
        1e-10,
    );

    file_c.modified_ms = ((now - 3600) as u64) * 1000;
    compact_state(&mut file_c, now, oldest, &utc, Some(&mut seen));
    assert_eq!(file_c.pending.len(), 0);
    let after = aggregate_states(&[&file_a, &file_b, &file_c], now, &utc, Some(&seen), None);
    assert_eq!(after.month.totals.tokens, expected.month.totals.tokens);
    assert_eq!(after.month.totals.responses, 3);
    assert_close(after.month.totals.cost, expected.month.totals.cost, 1e-10);
    assert_close(
        month_cost_states(&[&file_a, &file_b, &file_c], now, &utc, Some(&seen), None),
        month_cost_raw(&raw, now, &utc),
        1e-10,
    );
}

#[test]
fn applies_output_deltas_for_over_10m_streaming_turns_and_prunes_seen_keys() {
    let start = 1_794_830_000;
    let oldest = start - 31 * DAY_SECS;
    let utc = |_: i64| 0;
    let mk = |at: i64, output: u64, key: &str| Entry {
        at,
        source: Source::Claude,
        model: "claude-opus-5-5".into(),
        tokens: Tokens {
            input: 500,
            output,
            cache_read: 1500,
            cache_write: 50,
        },
        key: Some(key.to_owned()),
    };

    let chunk1 = mk(start, 20, "long-turn");
    let chunk2 = mk(start + 720, 95, "long-turn");
    let chunk3 = mk(start + 780, 140, "long-turn");
    let stale_dup = mk(start + 790, 60, "long-turn");
    let raw = vec![
        chunk1.clone(),
        chunk2.clone(),
        chunk3.clone(),
        stale_dup.clone(),
    ];

    let mut seen = SeenKeys::new();
    let mut state = FileState::new();
    state.modified_ms = (start as u64) * 1000;
    ingest_entry(&mut state, chunk1, oldest, start, &utc, Some(&mut seen));

    let after_cold = start + 700;
    compact_state(&mut state, after_cold, oldest, &utc, Some(&mut seen));
    assert_eq!(state.pending.len(), 0);

    state.modified_ms = ((start + 790) as u64) * 1000;
    ingest_entry(
        &mut state,
        chunk2,
        oldest,
        start + 790,
        &utc,
        Some(&mut seen),
    );
    ingest_entry(
        &mut state,
        chunk3,
        oldest,
        start + 790,
        &utc,
        Some(&mut seen),
    );
    ingest_entry(
        &mut state,
        stale_dup,
        oldest,
        start + 790,
        &utc,
        Some(&mut seen),
    );
    compact_state(&mut state, start + 790, oldest, &utc, Some(&mut seen));

    let mut expected = aggregate_raw(&raw, start + 790, &utc);
    expected.files = 1;
    assert_eq!(
        aggregate_states(&[&state], start + 790, &utc, Some(&seen), None),
        expected
    );
    assert_close(
        month_cost_states(&[&state], start + 790, &utc, Some(&seen), None),
        month_cost_raw(&raw, start + 790, &utc),
        1e-10,
    );

    prune_seen_keys(&mut seen, start + 30 * DAY_SECS, &utc);
    assert!(seen.contains_key("long-turn"));
    prune_seen_keys(&mut seen, start + 31 * DAY_SECS, &utc);
    assert!(!seen.contains_key("long-turn"));
}

#[test]
fn preserves_shared_history_on_fork_when_parent_evicted() {
    let now = 1_794_830_400;
    let oldest = now - 31 * DAY_SECS;
    let utc = |_: i64| 0;
    let mk = |at: i64, output: u64, key: &str| Entry {
        at,
        source: Source::Claude,
        model: "claude-opus-5-5".into(),
        tokens: Tokens {
            input: 2000,
            output,
            cache_read: 4000,
            cache_write: 200,
        },
        key: Some(key.to_owned()),
    };

    let shared1 = mk(now - 5 * DAY_SECS, 80, "fork-shared-1");
    let shared2 = mk(now - 4 * DAY_SECS, 110, "fork-shared-2");
    let fork_own = mk(now - DAY_SECS, 90, "fork-own-3");
    let raw = vec![shared1.clone(), shared2.clone(), fork_own.clone()];

    let mut seen = SeenKeys::new();
    let mut parent = FileState::new();
    parent.modified_ms = ((now - 3600) as u64) * 1000;
    ingest_entry(
        &mut parent,
        shared1.clone(),
        oldest,
        now,
        &utc,
        Some(&mut seen),
    );
    ingest_entry(
        &mut parent,
        shared2.clone(),
        oldest,
        now,
        &utc,
        Some(&mut seen),
    );
    compact_state(&mut parent, now, oldest, &utc, Some(&mut seen));

    let mut fork = FileState::new();
    fork.modified_ms = ((now - 1800) as u64) * 1000;
    ingest_entry(&mut fork, shared1, oldest, now, &utc, Some(&mut seen));
    ingest_entry(&mut fork, shared2, oldest, now, &utc, Some(&mut seen));
    ingest_entry(&mut fork, fork_own, oldest, now, &utc, Some(&mut seen));
    compact_state(&mut fork, now, oldest, &utc, Some(&mut seen));

    let mut expected_all = aggregate_raw(&raw, now, &utc);
    expected_all.files = 2;
    assert_eq!(
        aggregate_states(&[&parent, &fork], now, &utc, Some(&seen), None),
        expected_all
    );

    let mut dropped = HashSet::new();
    dropped.insert(parent.id);
    drop_seen_for_states(&mut seen, &dropped);

    let mut expected_after = aggregate_raw(&raw, now, &utc);
    expected_after.files = 1;
    assert_eq!(
        aggregate_states(&[&fork], now, &utc, Some(&seen), None),
        expected_after
    );
    assert_close(
        month_cost_states(&[&fork], now, &utc, Some(&seen), None),
        month_cost_raw(&raw, now, &utc),
        1e-10,
    );

    compact_state(&mut fork, now, oldest, &utc, Some(&mut seen));
    assert_eq!(fork.suppressed.len(), 0);
    assert_eq!(
        aggregate_states(&[&fork], now, &utc, Some(&seen), None),
        expected_after
    );
    assert_close(
        month_cost_states(&[&fork], now, &utc, Some(&seen), None),
        month_cost_raw(&raw, now, &utc),
        1e-10,
    );
}

#[test]
fn scopes_deduplication_to_matched_states_for_cross_space_forks() {
    let now = 1_794_830_400;
    let oldest = now - 31 * DAY_SECS;
    let utc = |_: i64| 0;
    let mk = |at: i64, output: u64, key: &str| Entry {
        at,
        source: Source::Claude,
        model: "claude-opus-5-5".into(),
        tokens: Tokens {
            input: 2000,
            output,
            cache_read: 4000,
            cache_write: 200,
        },
        key: Some(key.to_owned()),
    };

    let shared1 = mk(now - 3 * DAY_SECS, 80, "cross-1");
    let shared2 = mk(now - 2 * DAY_SECS, 120, "cross-2");
    let fork_b_own = mk(now - DAY_SECS, 60, "cross-b-own");
    let fork_c_own = mk(now - DAY_SECS, 70, "cross-c-own");

    let mut seen = SeenKeys::new();
    let mut space_a = FileState::new();
    space_a.modified_ms = ((now - 3600) as u64) * 1000;
    ingest_entry(
        &mut space_a,
        shared1.clone(),
        oldest,
        now,
        &utc,
        Some(&mut seen),
    );
    ingest_entry(
        &mut space_a,
        shared2.clone(),
        oldest,
        now,
        &utc,
        Some(&mut seen),
    );
    compact_state(&mut space_a, now, oldest, &utc, Some(&mut seen));

    let mut space_b1 = FileState::new();
    space_b1.modified_ms = ((now - 1800) as u64) * 1000;
    ingest_entry(
        &mut space_b1,
        shared1.clone(),
        oldest,
        now,
        &utc,
        Some(&mut seen),
    );
    ingest_entry(
        &mut space_b1,
        shared2.clone(),
        oldest,
        now,
        &utc,
        Some(&mut seen),
    );
    ingest_entry(
        &mut space_b1,
        fork_b_own.clone(),
        oldest,
        now,
        &utc,
        Some(&mut seen),
    );
    compact_state(&mut space_b1, now, oldest, &utc, Some(&mut seen));

    let mut space_b2 = FileState::new();
    space_b2.modified_ms = ((now - 1800) as u64) * 1000;
    ingest_entry(
        &mut space_b2,
        shared1.clone(),
        oldest,
        now,
        &utc,
        Some(&mut seen),
    );
    ingest_entry(
        &mut space_b2,
        shared2.clone(),
        oldest,
        now,
        &utc,
        Some(&mut seen),
    );
    ingest_entry(
        &mut space_b2,
        fork_c_own.clone(),
        oldest,
        now,
        &utc,
        Some(&mut seen),
    );
    compact_state(&mut space_b2, now, oldest, &utc, Some(&mut seen));

    assert_close(
        month_cost_states(&[&space_b1], now, &utc, Some(&seen), None),
        month_cost_raw(
            &[shared1.clone(), shared2.clone(), fork_b_own.clone()],
            now,
            &utc,
        ),
        1e-10,
    );
    assert_close(
        month_cost_states(&[&space_b1, &space_b2], now, &utc, Some(&seen), None),
        month_cost_raw(
            &[
                shared1.clone(),
                shared2.clone(),
                fork_b_own.clone(),
                fork_c_own.clone(),
            ],
            now,
            &utc,
        ),
        1e-10,
    );
    assert_close(
        month_cost_states(
            &[&space_a, &space_b1, &space_b2],
            now,
            &utc,
            Some(&seen),
            None,
        ),
        month_cost_raw(&[shared1, shared2, fork_b_own, fork_c_own], now, &utc),
        1e-10,
    );
}

#[test]
fn data_dir_and_path_validation_and_price_cache_roundtrip() {
    assert_eq!(
        data_dir_with_env(Path::new("/u/.aries/service"), Some(Path::new("/other"))),
        Path::new("/u/.aries")
    );
    assert_eq!(
        data_dir_with_env(
            Path::new("/u/.aries/spaces/work"),
            Some(Path::new("/other"))
        ),
        Path::new("/u/.aries")
    );
    assert_eq!(
        data_dir_with_env(Path::new("/custom/sub"), Some(Path::new("/custom"))),
        Path::new("/custom")
    );
    assert_eq!(
        data_dir_with_env(
            Path::new("/tmp/isolated-test"),
            Some(Path::new("/u/.aries"))
        ),
        Path::new("/tmp/isolated-test")
    );

    assert!(valid_target_home("/Users/me/.aries/service"));
    assert!(!valid_target_home("relative/path"));
    assert!(!valid_target_home("/Users/me/../etc"));
    assert!(!valid_target_home("/Users/me\0/bad"));

    let dir = tempfile::tempdir().unwrap();
    let mut prices = HashMap::new();
    prices.insert(
        "claude-test-9".to_owned(),
        Price {
            input: 2.5,
            output: 12.5,
            cache_write: 3.0,
            cache_read: 0.25,
        },
    );
    save_kept_prices(dir.path(), 1_750_000_000, &prices);
    let (at, loaded) = read_kept_prices(dir.path()).unwrap();
    assert_eq!(at, 1_750_000_000);
    assert_eq!(loaded, prices);
}

#[tokio::test]
async fn tracks_cross_space_fork_spend_survives_parent_deletion_and_enforces_cap_refusal() {
    let root = tempfile::tempdir().unwrap();
    let svc_home = root.path().join("service");
    let claude_dir = root.path().join("claude");
    let codex_dir = root.path().join("codex");
    let space_a = root.path().join("spaces").join("a");
    let space_b = root.path().join("spaces").join("b");
    let proj_dir = claude_dir.join("projects").join("proj");
    fs::create_dir_all(&svc_home).unwrap();
    fs::create_dir_all(&proj_dir).unwrap();
    fs::create_dir_all(space_a.join("agents")).unwrap();
    fs::create_dir_all(&space_b).unwrap();

    crate::config::update(
        &svc_home,
        &json!({
            "providers": {
                "claude": { "env": { "CLAUDE_CONFIG_DIR": claude_dir } },
                "codex": { "env": { "CODEX_HOME": codex_dir } }
            }
        }),
    )
    .unwrap();

    let ts = (chrono::Utc::now() - chrono::Duration::hours(1)).to_rfc3339();
    let mk_line = |id: &str, input: u64, output: u64| {
        json!({
            "type": "assistant",
            "timestamp": ts,
            "requestId": format!("req-{id}"),
            "message": {
                "id": format!("msg-{id}"),
                "model": "claude-opus-5-5",
                "usage": {
                    "input_tokens": input,
                    "output_tokens": output,
                    "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 0
                }
            }
        })
        .to_string()
    };

    let parent_id = "11111111-1111-4111-8111-111111111111";
    let fork_id = "22222222-2222-4222-8222-222222222222";
    let parent_path = proj_dir.join(format!("{parent_id}.jsonl"));
    let fork_path = proj_dir.join(format!("{fork_id}.jsonl"));
    let shared_line = mk_line("shared", 500_000, 50_000);
    let fork_line = mk_line("fork-only", 250_000, 25_000);
    fs::write(&parent_path, format!("{shared_line}\n")).unwrap();
    fs::write(&fork_path, format!("{shared_line}\n{fork_line}\n")).unwrap();
    fs::write(
        space_a.join("agents").join("a.json"),
        json!({ "persistence": { "sessionId": parent_id } }).to_string(),
    )
    .unwrap();
    fs::write(
        space_b.join("state.json"),
        json!({ "agents": { "ag-b": { "persistence": { "sessionId": fork_id } } } }).to_string(),
    )
    .unwrap();

    let space_a_str = space_a.to_string_lossy().into_owned();
    let space_b_str = space_b.to_string_lossy().into_owned();

    let _ = set_space_cap(svc_home.clone(), space_a_str.clone(), Some(100.006))
        .await
        .unwrap();
    let limits = set_space_cap(svc_home.clone(), space_b_str.clone(), Some(2.0))
        .await
        .unwrap();

    let shared_cost = (500_000.0 * 4.0 + 50_000.0 * 20.0) / 1e6;
    let fork_cost = (250_000.0 * 4.0 + 25_000.0 * 20.0) / 1e6;
    assert_eq!(limits["caps"][&space_a_str], json!(100.01));
    assert_close(
        limits["spends"][&space_a_str]["spent"].as_f64().unwrap(),
        shared_cost,
        1e-6,
    );
    assert_close(
        limits["spends"][&space_b_str]["spent"].as_f64().unwrap(),
        shared_cost + fork_cost,
        1e-6,
    );

    assert!(space_cap_refusal(space_a.clone()).await.is_none());
    let refusal = space_cap_refusal(space_b.clone()).await.unwrap();
    assert_eq!(
        refusal,
        format!(
            "This space has used its monthly limit (${:.2} of $2.00). Ask its owner to raise it, or wait for next month.",
            shared_cost + fork_cost
        )
    );

    let caps_path = root.path().join("space-limits.json");
    fs::write(
        &caps_path,
        json!({ &space_a_str: 100.01, &space_b_str: 50.0 }).to_string(),
    )
    .unwrap();
    assert!(space_cap_refusal(space_b.clone()).await.is_none());

    let _ = set_space_cap(svc_home.clone(), space_b_str.clone(), None)
        .await
        .unwrap();
    assert!(space_cap_refusal(space_b.clone()).await.is_none());
    let after_clear = space_limits(svc_home.clone()).await.unwrap();
    assert!(after_clear["caps"].get(&space_b_str).is_none());

    let before_delete: Value = local_usage(svc_home.clone()).await.unwrap();
    assert_close(
        before_delete["report"]["month"]["totals"]["c"]
            .as_f64()
            .unwrap(),
        shared_cost + fork_cost,
        1e-6,
    );
    assert_eq!(before_delete["report"]["month"]["totals"]["r"], 2);

    fs::remove_file(&parent_path).unwrap();
    let after_delete: Value = local_usage(svc_home.clone()).await.unwrap();
    assert_close(
        after_delete["report"]["month"]["totals"]["c"]
            .as_f64()
            .unwrap(),
        shared_cost + fork_cost,
        1e-6,
    );
    assert_eq!(after_delete["report"]["month"]["totals"]["r"], 2);

    let truncated_line = mk_line("trunc", 100_000, 10_000);
    fs::write(&fork_path, format!("{truncated_line}\n")).unwrap();
    let after_truncate: Value = local_usage(svc_home.clone()).await.unwrap();
    let trunc_cost = (100_000.0 * 4.0 + 10_000.0 * 20.0) / 1e6;
    assert_close(
        after_truncate["report"]["month"]["totals"]["c"]
            .as_f64()
            .unwrap(),
        trunc_cost,
        1e-6,
    );
    assert_eq!(after_truncate["report"]["month"]["totals"]["r"], 1);
}

#[tokio::test]
async fn space_cap_refusal_measures_on_demand_on_cold_start() {
    let root = tempfile::tempdir().unwrap();
    let svc_home = root.path().join("service");
    let claude_dir = root.path().join("claude");
    let codex_dir = root.path().join("codex");
    let proj_dir = claude_dir.join("projects").join("proj");
    fs::create_dir_all(&proj_dir).unwrap();
    fs::create_dir_all(&svc_home).unwrap();
    fs::create_dir_all(svc_home.join("agents")).unwrap();

    let session_id = "44444444-4444-4444-8444-444444444444";
    let ts = (chrono::Utc::now() - chrono::Duration::hours(1)).to_rfc3339();
    let line = json!({
        "type": "assistant",
        "timestamp": ts,
        "requestId": "req-cold",
        "message": {
            "id": "msg-cold",
            "model": "claude-opus-5-5",
            "usage": {
                "input_tokens": 500_000,
                "output_tokens": 50_000,
                "cache_read_input_tokens": 0,
                "cache_creation_input_tokens": 0
            }
        }
    });
    fs::write(
        proj_dir.join(format!("{session_id}.jsonl")),
        format!("{line}\n"),
    )
    .unwrap();
    fs::write(
        svc_home.join("agents").join("a.json"),
        json!({ "persistence": { "sessionId": session_id } }).to_string(),
    )
    .unwrap();
    crate::config::update(
        &svc_home,
        &json!({
            "providers": {
                "claude": { "env": { "CLAUDE_CONFIG_DIR": claude_dir } },
                "codex": { "env": { "CODEX_HOME": codex_dir } }
            }
        }),
    )
    .unwrap();
    let svc_str = svc_home.to_string_lossy().into_owned();
    fs::write(
        root.path().join("space-limits.json"),
        json!({ &svc_str: 1.5 }).to_string(),
    )
    .unwrap();

    let refusal = space_cap_refusal(svc_home.clone()).await.unwrap();
    assert_eq!(
        refusal,
        "This space has used its monthly limit ($3.00 of $1.50). Ask its owner to raise it, or wait for next month."
    );
}
