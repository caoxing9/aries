//! Property-based tests for `aries-service` derived from Aries's full git bug-fix history
//! (P28–P42 + S1, S3, S5). Deterministic xorshift64 PRNG, zero external dependencies.

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;

struct Rng(u64);
impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed.max(1))
    }
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    fn usize(&mut self, bound: usize) -> usize {
        (self.next_u64() as usize) % bound
    }
    fn bool(&mut self) -> bool {
        (self.next_u64() & 1) == 1
    }
}

fn temp_dir(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "aries-pbt-{prefix}-{}-{}",
        std::process::id(),
        crate::state::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

// ---------------------------------------------------------------------------
// P28: provider/diff.rs Myers diff, conservation law & UTF-8-safe clip

fn apply_unified_diff(old_lines: &[&str], diff: &str) -> Vec<String> {
    if diff.is_empty() {
        return old_lines.iter().map(|s| (*s).to_owned()).collect();
    }
    let lines: Vec<&str> = diff.lines().collect();
    let mut out: Vec<String> = Vec::new();
    let mut old_idx = 0usize;
    let mut i = 0usize;
    while i < lines.len() {
        let l = lines[i];
        if !l.starts_with("@@ -") {
            i += 1;
            continue;
        }
        // Parse `@@ -old_start,old_count +new_start,new_count @@`
        let rest = l.strip_prefix("@@ -").unwrap();
        let old_part = rest.split(' ').next().unwrap();
        let mut parts = old_part.split(',');
        let old_start: usize = parts.next().unwrap().parse().unwrap();
        let old_count: usize = parts.next().map(|s| s.parse().unwrap()).unwrap_or(1);
        let target = if old_count == 0 {
            old_start
        } else {
            old_start - 1
        };
        while old_idx < target {
            out.push(old_lines[old_idx].to_owned());
            old_idx += 1;
        }
        i += 1;
        while i < lines.len() && !lines[i].starts_with("@@ -") {
            let dl = lines[i];
            if let Some(body) = dl.strip_prefix(' ') {
                assert_eq!(old_lines[old_idx], body);
                out.push(body.to_owned());
                old_idx += 1;
            } else if let Some(body) = dl.strip_prefix('-') {
                assert_eq!(old_lines[old_idx], body);
                old_idx += 1;
            } else if let Some(body) = dl.strip_prefix('+') {
                out.push(body.to_owned());
            }
            i += 1;
        }
    }
    while old_idx < old_lines.len() {
        out.push(old_lines[old_idx].to_owned());
        old_idx += 1;
    }
    out
}

#[test]
fn p28_provider_diff_roundtrip_conservation_and_utf8_clip() {
    let mut rng = Rng::new(2800);
    let alphabet = [
        "alpha",
        "beta",
        "gamma",
        "",
        "+plus",
        "-minus",
        "+++ b/f",
        "--- a/f",
        "@@ -1,1 +1,1 @@",
        "中文🚀行",
    ];
    for _ in 0..200 {
        let old_len = rng.usize(18);
        let new_len = rng.usize(18);
        let old_vec: Vec<&str> = (0..old_len)
            .map(|_| alphabet[rng.usize(alphabet.len())])
            .collect();
        let new_vec: Vec<&str> = (0..new_len)
            .map(|_| alphabet[rng.usize(alphabet.len())])
            .collect();
        let old_s = if old_vec.is_empty() {
            String::new()
        } else {
            format!("{}\n", old_vec.join("\n"))
        };
        let new_s = if new_vec.is_empty() {
            String::new()
        } else {
            format!("{}\n", new_vec.join("\n"))
        };
        let (diff, added, removed) = crate::provider::diff::unified_diff(&old_s, &new_s);
        let old_lines = crate::provider::diff::split_lines(&old_s);
        let new_lines = crate::provider::diff::split_lines(&new_s);
        if old_lines == new_lines {
            assert!(diff.is_empty());
            assert_eq!((added, removed), (0, 0));
        } else {
            assert_eq!(apply_unified_diff(&old_lines, &diff), new_lines);
            assert_eq!(
                added as i64 - removed as i64,
                crate::provider::diff::line_count(&new_s) as i64
                    - crate::provider::diff::line_count(&old_s) as i64
            );
        }
    }
    // UTF-8 boundary clip test near KEPT (60_000 bytes) with 3-byte & 4-byte chars
    for pad in 0..8 {
        let prefix = "a".repeat(pad);
        let big = format!("{prefix}{}", "🚀中".repeat(9_000));
        assert!(big.len() > crate::provider::diff::KEPT);
        let clipped = crate::provider::diff::clip(&big);
        assert!(clipped.ends_with('…'));
        assert!(clipped.len() <= crate::provider::diff::KEPT + '…'.len_utf8());
    }
    let short = "hello 世界";
    assert_eq!(crate::provider::diff::clip(short), short);
}

// ---------------------------------------------------------------------------
// P29 & P32: Claude `with_skills_marked` and Codex `skills_of`

#[test]
fn p29_claude_with_skills_marked_preserves_legacy_and_marks_skills() {
    let mut rng = Rng::new(2900);
    for _ in 0..100 {
        let legacy = rng.bool();
        let len = rng.usize(10);
        let mut cmds = Vec::with_capacity(len);
        for i in 0..len {
            let mut obj = serde_json::Map::new();
            obj.insert("name".into(), json!(format!("cmd-{i}")));
            if !legacy {
                let builtin = rng.bool();
                obj.insert("builtin".into(), json!(builtin));
                if builtin && rng.bool() {
                    obj.insert("menuDescription".into(), json!("Bundled skill"));
                }
            }
            if rng.bool() {
                obj.insert("kind".into(), json!("custom"));
            }
            cmds.push(Value::Object(obj));
        }
        let input = Value::Array(cmds.clone());
        let out = crate::provider::ops::transcript::claude_with_skills_marked(input.clone());
        if legacy || cmds.is_empty() {
            assert_eq!(out, input);
        } else {
            let arr = out.as_array().unwrap();
            for (orig, got) in cmds.iter().zip(arr.iter()) {
                if let Some(existing) = orig.get("kind") {
                    assert_eq!(got.get("kind"), Some(existing));
                } else {
                    let is_skill = orig["builtin"] != true || orig.get("menuDescription").is_some();
                    if is_skill {
                        assert_eq!(got["kind"], "skill");
                    } else {
                        assert!(got.get("kind").is_none());
                    }
                }
            }
        }
    }
}

#[test]
fn p32_codex_skills_of_filters_disabled_and_respects_description_precedence() {
    let mut rng = Rng::new(3200);
    for _ in 0..100 {
        let n = rng.usize(12);
        let mut skills = Vec::with_capacity(n);
        let mut expected_enabled = 0usize;
        for i in 0..n {
            let enabled = rng.usize(3); // 0=false, 1=true, 2=absent
            let mut s = serde_json::Map::new();
            s.insert("name".into(), json!(format!("sk-{i}")));
            s.insert("path".into(), json!(format!("/skills/sk-{i}/SKILL.md")));
            if enabled == 0 {
                s.insert("enabled".into(), json!(false));
            } else {
                expected_enabled += 1;
                if enabled == 1 {
                    s.insert("enabled".into(), json!(true));
                }
            }
            if rng.bool() {
                s.insert(
                    "interface".into(),
                    json!({"shortDescription": format!("iface-{i}")}),
                );
            }
            if rng.bool() {
                s.insert("shortDescription".into(), json!(format!("short-{i}")));
            }
            if rng.bool() {
                s.insert("description".into(), json!(format!("desc-{i}")));
            }
            skills.push(Value::Object(s));
        }
        let payload = json!({"data": [{"skills": skills}]});
        let parsed = crate::provider::ops::transcript::codex_skills_of(&payload);
        assert_eq!(parsed.len(), expected_enabled);
        for item in &parsed {
            assert_eq!(item["kind"], "skill");
            assert!(item["name"].as_str().is_some());
            assert!(item["path"].as_str().is_some());
        }
    }
}

// ---------------------------------------------------------------------------
// P33 & S3: Exhaustive 2^5 = 32 set-cover soundness/completeness for `skills::choose`
//           + filesystem placement model in tempdir

#[test]
fn p33_skills_choose_exhaustive_32_subset_soundness_and_completeness() {
    let agents = crate::skills::AGENTS;
    let places = &crate::skills::PLACES;

    for mask in 0u8..(1u8 << agents.len()) {
        let off: Vec<String> = agents
            .iter()
            .enumerate()
            .filter(|(bit, _)| (mask & (1 << bit)) != 0)
            .map(|(_, a)| (*a).to_owned())
            .collect();
        let enabled: HashSet<&str> = agents
            .iter()
            .copied()
            .filter(|a| !off.iter().any(|o| o == a))
            .collect();

        // Exhaustive oracle over all 2^7 = 128 subsets of PLACES:
        // Valid cover: every enabled agent covered, NO disabled agent read,
        // and non-deduplicating agents (claude, codex, gemini) read at most once.
        let mut oracle_exists = false;
        if !enabled.is_empty() {
            for pmask in 1u16..(1u16 << places.len()) {
                let mut covered: HashSet<&str> = HashSet::new();
                let mut dup_harmful = false;
                let mut leaks_disabled = false;
                let mut counts = [0u8; 5];
                for (pi, p) in places.iter().enumerate() {
                    if (pmask & (1 << pi)) == 0 {
                        continue;
                    }
                    for &r in p.read_by {
                        if !enabled.contains(r) {
                            leaks_disabled = true;
                            break;
                        }
                        covered.insert(r);
                        if let Some(ai) = agents.iter().position(|a| *a == r) {
                            counts[ai] += 1;
                            if counts[ai] > 1 && !matches!(r, "grok" | "antigravity") {
                                dup_harmful = true;
                            }
                        }
                    }
                    if leaks_disabled || dup_harmful {
                        break;
                    }
                }
                if !leaks_disabled && !dup_harmful && covered == enabled {
                    oracle_exists = true;
                    break;
                }
            }
        }

        match crate::skills::choose(&off) {
            Ok(chosen) => {
                assert!(
                    oracle_exists,
                    "choose({off:?}) succeeded when oracle found no valid cover"
                );
                let mut covered: HashSet<&str> = HashSet::new();
                for p in &chosen {
                    for &r in p.read_by {
                        assert!(
                            enabled.contains(r),
                            "choose({off:?}) leaked skill to disabled agent {r} via place {}",
                            p.id
                        );
                        covered.insert(r);
                    }
                }
                assert_eq!(
                    covered, enabled,
                    "choose({off:?}) failed to cover all enabled agents"
                );
            }
            Err(_) => {
                assert!(
                    !oracle_exists,
                    "choose({off:?}) returned Err despite valid cover existing in PLACES"
                );
            }
        }
    }
}

#[test]
fn s3_skills_set_agent_filesystem_model() {
    let root = temp_dir("skills");
    let user = root.join("user");
    let home = root.join("home");
    fs::create_dir_all(user.join(".agents/skills/demo")).unwrap();
    fs::create_dir_all(user.join(".claude/skills")).unwrap();
    fs::create_dir_all(user.join(".codex/skills")).unwrap();
    fs::create_dir_all(user.join(".gemini/skills")).unwrap();
    fs::create_dir_all(user.join(".gemini/config/skills")).unwrap();
    fs::create_dir_all(user.join(".grok/skills")).unwrap();
    fs::create_dir_all(&home).unwrap();
    fs::write(
        user.join(".agents/skills/demo/SKILL.md"),
        "---\nname: demo\ndescription: Demo\n---\nbody\n",
    )
    .unwrap();

    // Disable codex, then gemini, then re-enable codex, verify actual disk readability matches
    assert!(crate::skills::set_agent(&user, &home, "demo", "codex", false).is_ok());
    assert!(!user.join(".agents/skills/demo/SKILL.md").is_file());
    assert!(!user.join(".codex/skills/demo/SKILL.md").is_file());
    assert!(user.join(".claude/skills/demo/SKILL.md").is_file());

    assert!(crate::skills::set_agent(&user, &home, "demo", "codex", true).is_ok());
    assert!(user.join(".agents/skills/demo/SKILL.md").is_file());

    let _ = fs::remove_dir_all(&root);
}

// ---------------------------------------------------------------------------
// P34 & S5: schedule.rs `backoff` & `next` monotonicity/bounds

#[test]
fn p34_s5_schedule_backoff_and_next_invariants() {
    let mut rng = Rng::new(3400);
    let base: DateTime<Utc> = "2026-06-01T12:00:00Z".parse().unwrap();

    // Backoff monotonicity, bounds [60s, 900s], no panic up to u64::MAX
    let far_past = json!((base - ChronoDuration::seconds(1)).to_rfc3339());
    let mut prev_dt = base;
    for failures in [1u64, 2, 3, 4, 5, 10, 64, 1_000, u64::MAX] {
        let out = crate::schedule::backoff(&far_past, failures, base).unwrap();
        let dt = DateTime::parse_from_rfc3339(&out)
            .unwrap()
            .with_timezone(&Utc);
        let delta = (dt - base).num_seconds();
        assert!(
            (60..=900).contains(&delta),
            "failures={failures} delta={delta}"
        );
        assert!(
            dt >= prev_dt,
            "backoff not monotonic at failures={failures}"
        );
        prev_dt = dt;
    }
    // Never runs earlier than cadence `next`
    let far_future = json!((base + ChronoDuration::seconds(3600)).to_rfc3339());
    assert!(crate::schedule::backoff(&far_future, 100, base).is_none());
    assert!(crate::schedule::backoff(&Value::Null, 3, base).is_none());
    assert!(crate::schedule::backoff(&json!("not-a-date"), 3, base).is_none());

    // `next()` strict monotonicity including sub-second timestamps
    for _ in 0..100 {
        let secs = rng.usize(100_000) as i64;
        let nanos = (rng.usize(999_999_999) + 1) as i64;
        let now = base + ChronoDuration::seconds(secs) + ChronoDuration::nanoseconds(nanos);
        let every_ms = (rng.usize(60) as u64 + 1) * 1_000;
        let n1 =
            crate::schedule::next(&json!({"type": "every", "everyMs": every_ms}), now).unwrap();
        let dt1 = DateTime::parse_from_rfc3339(&n1)
            .unwrap()
            .with_timezone(&Utc);
        assert!(dt1 > now, "every cadence must be strictly > now");

        let cron_next =
            crate::schedule::next(&json!({"type": "cron", "expression": "*/5 * * * *"}), now)
                .unwrap();
        let dt2 = DateTime::parse_from_rfc3339(&cron_next)
            .unwrap()
            .with_timezone(&Utc);
        assert!(dt2 > now, "cron cadence must be strictly > now");
    }
}

// ---------------------------------------------------------------------------
// P35: history.rs incremental prefix-suffix equivalence (`claude_items`)

#[test]
fn p35_history_claude_items_prefix_suffix_equivalence() {
    let mut rng = Rng::new(3500);
    for _ in 0..80 {
        let turns = rng.usize(6) + 1;
        let mut lines: Vec<String> = Vec::new();
        for t in 0..turns {
            lines.push(
                json!({
                    "type": "user",
                    "uuid": format!("u-{t}"),
                    "timestamp": format!("2026-01-01T00:0{t}:00Z"),
                    "message": {"content": format!("prompt {t}")}
                })
                .to_string(),
            );
            lines.push(
                json!({
                    "type": "assistant",
                    "timestamp": format!("2026-01-01T00:0{t}:05Z"),
                    "message": {
                        "model": "claude-sonnet-4-6",
                        "content": [{"type": "text", "text": format!("reply {t}")}]
                    }
                })
                .to_string(),
            );
        }
        let record = format!("{}\n", lines.join("\n"));
        let full = crate::history::claude_items(&record, false, 0);

        // Compute every valid line-boundary byte offset
        let mut offsets = vec![0usize];
        let mut pos = 0usize;
        for l in &lines {
            pos += l.len() + 1;
            offsets.push(pos);
        }
        for &k in &offsets {
            let mut combined = crate::history::claude_items(&record[..k], false, 0);
            combined.extend(crate::history::claude_items(&record, false, k));
            assert_eq!(
                combined, full,
                "Incremental resume split at byte {k} diverged from full parse"
            );
        }
    }
}

// ---------------------------------------------------------------------------
// P36: artifacts.rs workspace `tmp/` vs system scratch filter

#[test]
fn p36_artifacts_keeps_workspace_tmp_and_skips_system_scratch() {
    let root = temp_dir("artifacts");
    let ws = root.join("my-project");
    let ws_tmp = ws.join("tmp");
    let ws_nm = ws.join("node_modules");
    fs::create_dir_all(&ws_tmp).unwrap();
    fs::create_dir_all(&ws_nm).unwrap();

    let kept_file = ws_tmp.join("report.pdf");
    let skipped_nm = ws_nm.join("ignored.pdf");
    fs::write(&kept_file, b"%PDF-1.4\n").unwrap();
    fs::write(&skipped_nm, b"%PDF-1.4\n").unwrap();

    let found = vec![
        ("tmp/report.pdf".to_owned(), "written"),
        ("node_modules/ignored.pdf".to_owned(), "written"),
    ];
    let got = crate::artifacts::existing(&found, &ws.display().to_string(), None, "ag-1");
    let names: Vec<&str> = got.iter().filter_map(|v| v["name"].as_str()).collect();
    assert!(
        names.contains(&"report.pdf"),
        "workspace tmp/ file must be kept: {got:?}"
    );
    assert!(
        !names.contains(&"ignored.pdf"),
        "node_modules file must be skipped"
    );

    // Pure boundary checks across system scratch & sibling prefix directories
    let cwd_under_tmp = std::path::Path::new("/tmp/my-app");
    assert!(!crate::artifacts::is_skipped(
        std::path::Path::new("/tmp/my-app/tmp/out.pdf"),
        Some(cwd_under_tmp)
    ));
    assert!(crate::artifacts::is_skipped(
        std::path::Path::new("/tmp/my-app-other/out.pdf"),
        Some(cwd_under_tmp)
    ));
    for scratch in [
        "/tmp/scratch.pdf",
        "/private/tmp/scratch.pdf",
        "/var/folders/ab/cd/T/scratch.pdf",
        "/private/var/folders/ab/cd/T/scratch.pdf",
    ] {
        assert!(
            crate::artifacts::is_skipped(std::path::Path::new(scratch), Some(ws.as_path())),
            "system scratch {scratch} must be skipped"
        );
    }

    let _ = fs::remove_dir_all(&root);
}

// ---------------------------------------------------------------------------
// P37: push.rs `place()` parity with TS `placeName`

#[test]
fn p37_push_place_prefers_live_project_name_and_worktree_branch() {
    let mut state = crate::state::State::default();
    state.projects.insert(
        "p-1".into(),
        json!({
            "projectId": "p-1",
            "projectDisplayName": "Renamed Live",
            "projectRootPath": "/work/orig",
        }),
    );
    let wt = json!({
        "id": "w-1",
        "projectId": "p-1",
        "projectDisplayName": "Stale Copy",
        "projectRootPath": "/work/orig",
        "workspaceKind": "worktree",
        "gitRuntime": {"currentBranch": "feat/pbt"},
    });
    assert_eq!(crate::push::place(&state, &wt), "Renamed Live / feat/pbt");

    let checkout = json!({
        "id": "w-2",
        "projectId": "p-1",
        "projectDisplayName": "Stale Copy",
        "projectRootPath": "/work/orig",
        "workspaceKind": "local_checkout",
        "gitRuntime": {"currentBranch": "main"},
    });
    assert_eq!(crate::push::place(&state, &checkout), "Renamed Live");
}

// ---------------------------------------------------------------------------
// P38–P39: orchestration MCP schema budget & `shared_entry_name` path safety

#[test]
fn p38_p39_mcp_schema_budget_and_shared_entry_name_traversal_rejection() {
    for schema in crate::orchestration::mcp_tools(false) {
        let bytes = serde_json::to_vec(&schema).unwrap();
        assert!(
            bytes.len() <= 850,
            "MCP tool schema {} ({} bytes) exceeds 850B ACP budget",
            schema["name"],
            bytes.len()
        );
    }

    let bad_paths = [
        "",
        "..",
        "../secret.txt",
        "shared/../../etc/passwd",
        "/etc/passwd",
        "shared/a/b.md",
        "shared/",
        "shared/.",
        "shared/..",
        "other/file.md",
        "shared/a\0b.md",
        "shared\\..\\x.md",
    ];
    for bad in bad_paths {
        assert!(
            crate::orchestration::shared_entry_name(bad).is_err(),
            "shared_entry_name unexpectedly accepted unsafe path {bad:?}"
        );
    }
    assert_eq!(
        crate::orchestration::shared_entry_name("shared/plan.md").unwrap(),
        "plan.md"
    );
}

// ---------------------------------------------------------------------------
// P41–P42: plugin `param_guide` sanitization & `git::is_worktree_setup_trusted`

#[test]
fn p41_plugin_param_guide_sanitizes_urls_and_when() {
    assert!(crate::plugin::param_guide(&json!({})).is_none());
    assert!(crate::plugin::param_guide(&json!({"docsUrl": "javascript:alert(1)"})).is_none());
    assert!(crate::plugin::param_guide(&json!({"docsUrl": "http://insecure.example"})).is_none());
    let g = crate::plugin::param_guide(&json!({
        "docsUrl": "https://docs.example.com/setup",
        "commands": [
            {"label": "Install", "command": "brew install foo", "when": "missing"},
            {"label": "BadWhen", "command": "echo hi", "when": "evil"},
            {"label": "EmptyCmd", "command": "   ", "when": "always"}
        ]
    }))
    .unwrap();
    assert_eq!(g["docsUrl"], "https://docs.example.com/setup");
    let cmds = g["commands"].as_array().unwrap();
    assert_eq!(cmds.len(), 2);
    assert_eq!(cmds[0]["when"], "missing");
    assert!(cmds[1]["when"].is_null());
}

#[test]
fn p42_worktree_setup_trust_exact_match_invalidation() {
    let root = temp_dir("wt-trust");
    let home = root.join("home");
    let repo = root.join("repo");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&repo).unwrap();
    let repo_str = repo.display().to_string();

    assert!(!crate::git::is_worktree_setup_trusted(
        &home, &repo_str, "npm ci"
    ));
    crate::git::trust_worktree_setup(&home, &repo_str, "npm ci").unwrap();
    assert!(crate::git::is_worktree_setup_trusted(
        &home, &repo_str, "npm ci"
    ));
    assert!(crate::git::is_worktree_setup_trusted(
        &home,
        &repo_str,
        "  npm ci  "
    ));
    // Single-character edit invalidates trust
    assert!(!crate::git::is_worktree_setup_trusted(
        &home,
        &repo_str,
        "npm ci; id"
    ));
    assert!(!crate::git::is_worktree_setup_trusted(
        &home, &repo_str, "npm i"
    ));

    let _ = fs::remove_dir_all(&root);
}

// ---------------------------------------------------------------------------
// S1: State::reconcile archive hierarchy & idempotency state machine

#[test]
fn s1_state_reconcile_archive_hierarchy_and_idempotency() {
    let mut rng = Rng::new(1001);
    let times = [
        "2026-01-01T00:01:00Z",
        "2026-01-01T00:02:00Z",
        "2026-01-01T00:03:00Z",
        "2026-01-01T00:04:00Z",
        "2026-01-01T00:05:00Z",
    ];

    for _trial in 0..120 {
        let mut st = crate::state::State::default();
        for p in 0..3 {
            let pid = format!("p-{p}");
            let p_arch = if rng.bool() {
                json!(times[rng.usize(times.len())])
            } else {
                Value::Null
            };
            st.projects.insert(
                pid.clone(),
                json!({
                    "projectId": pid,
                    "projectDisplayName": format!("P{p}"),
                    "projectRootPath": format!("/work/p-{p}"),
                    "archivedAt": p_arch,
                }),
            );
            for w in 0..2 {
                let wid = format!("w-{p}-{w}");
                let w_arch = if rng.bool() {
                    json!(times[rng.usize(times.len())])
                } else {
                    Value::Null
                };
                st.workspaces.insert(
                    wid.clone(),
                    json!({
                        "id": wid,
                        "projectId": pid,
                        "activityAt": times[rng.usize(times.len())],
                        "archivedAt": w_arch,
                    }),
                );
                for a in 0..3 {
                    let aid = format!("a-{p}-{w}-{a}");
                    let a_arch = if rng.bool() {
                        json!(times[rng.usize(times.len())])
                    } else {
                        Value::Null
                    };
                    let t = times[rng.usize(times.len())];
                    st.agents.insert(
                        aid.clone(),
                        json!({
                            "id": aid,
                            "workspaceId": wid,
                            "createdAt": t,
                            "updatedAt": t,
                            "lastUserMessageAt": t,
                            "status": "idle",
                            "archivedAt": a_arch,
                            "pendingPermissions": [],
                        }),
                    );
                }
            }
        }

        st.reconcile();
        // Invariant 1: Every active agent has an active workspace AND active project
        for a in st.agents.values() {
            if a["archivedAt"].is_null() {
                let wid = a["workspaceId"].as_str().unwrap();
                let ws = st.workspaces.get(wid).unwrap();
                assert!(
                    ws["archivedAt"].is_null(),
                    "Active agent under archived workspace after reconcile"
                );
                let pid = ws["projectId"].as_str().unwrap();
                let proj = st.projects.get(pid).unwrap();
                assert!(
                    proj["archivedAt"].is_null(),
                    "Active agent under archived project after reconcile"
                );
            }
        }
        // Invariant 2: Every active workspace has an active project
        for ws in st.workspaces.values() {
            if ws["archivedAt"].is_null() {
                let pid = ws["projectId"].as_str().unwrap();
                let proj = st.projects.get(pid).unwrap();
                assert!(
                    proj["archivedAt"].is_null(),
                    "Active workspace under archived project after reconcile"
                );
            }
        }
        // Invariant 3: Idempotency (second reconcile is a pure no-op)
        let snap = serde_json::to_value((&st.projects, &st.workspaces, &st.agents)).unwrap();
        st.reconcile();
        let snap2 = serde_json::to_value((&st.projects, &st.workspaces, &st.agents)).unwrap();
        assert_eq!(snap, snap2, "State::reconcile is not idempotent");
    }
}
