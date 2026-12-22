//! Reproducible micro/integration benchmarks for Aries Rust hot paths.
//! Run with: `cargo test --release -p aries-service --bin aries-service perf_bench -- --ignored --nocapture`

use crate::{git, history, host, provider, skills, skills_usage, state::State, timeline::Timeline};
use serde_json::json;
use std::{fs, process::Command, time::Instant};

fn median_ms(iters: usize, mut f: impl FnMut()) -> f64 {
    f(); // warmup
    let mut times = Vec::with_capacity(iters);
    for _ in 0..iters {
        let t0 = Instant::now();
        f();
        times.push(t0.elapsed().as_secs_f64() * 1000.0);
    }
    times.sort_by(|a, b| a.total_cmp(b));
    times[times.len() / 2]
}

#[test]
#[ignore]
fn run_rust_benchmarks() {
    // 1. Timeline::push streaming 8,000 tokens + 400 tool call updates + 40 saves
    {
        let ms = median_ms(3, || {
            let dir = tempfile::tempdir().unwrap();
            let mut tl = Timeline::load(dir.path().join("t.jsonl")).unwrap();
            tl.push(&json!({"type":"user_message","text":"go","messageId":"m1"}));
            for i in 0..400 {
                tl.push(&json!({"type":"tool_call","callId":format!("c{i}"),"status":"running"}));
            }
            for i in 0..400 {
                tl.push(&json!({"type":"tool_call","callId":format!("c{i}"),"status":"completed"}));
                if i % 10 == 0 {
                    tl.save().unwrap();
                }
            }
            let chunk = json!({"type":"assistant_message","text":"token "});
            for _ in 0..8000 {
                tl.push(&chunk);
            }
            assert_eq!(tl.last_reply().unwrap().len(), 8000 * 6);
        });
        println!(
            "BENCH | {:44} | {:10.3} ms",
            "rs:timeline.push (8k tokens + 400 tools)", ms
        );
    }

    // 1b. Timeline::push pure in-memory CPU streaming (20,000 tokens + 400 tool updates, 0 fsyncs)
    {
        let ms = median_ms(5, || {
            let dir = tempfile::tempdir().unwrap();
            let mut tl = Timeline::load(dir.path().join("t.jsonl")).unwrap();
            tl.push(&json!({"type":"user_message","text":"go","messageId":"m1"}));
            for i in 0..400 {
                tl.push(&json!({"type":"tool_call","callId":format!("c{i}"),"status":"running"}));
            }
            for i in 0..400 {
                tl.push(&json!({"type":"tool_call","callId":format!("c{i}"),"status":"completed"}));
            }
            let chunk = json!({"type":"assistant_message","text":"token "});
            for _ in 0..20_000 {
                tl.push(&chunk);
            }
            assert_eq!(tl.last_reply().unwrap().len(), 20_000 * 6);
        });
        println!(
            "BENCH | {:44} | {:10.3} ms",
            "rs:timeline.push CPU (20k tokens + 400 tools)", ms
        );
    }

    // 2. Host batch enrich over 800 agents (tree + flat + config.json)
    {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("config.json"),
            r#"{"providers":{"claude":{},"codex":{}}}"#,
        )
        .unwrap();
        let mut st = State::default();
        for i in 0..800 {
            let id = format!("a{i}");
            let mut ag = json!({
                "id": id,
                "provider": if i % 2 == 0 { "claude" } else { "codex" },
                "status": if i % 13 == 0 { "running" } else { "idle" },
                "totalDurationMs": 1000,
                "lastUsage": {"totalCostUsd": 0.01},
            });
            if i % 4 != 0 {
                let pid = format!("a{}", (i / 4) * 4);
                ag["parentAgentId"] = json!(pid);
                ag["lineage"] =
                    json!({"parentAgentId": pid, "role": "worker", "notifyParent": true});
            }
            st.agents.insert(id, ag);
        }
        let ms = median_ms(3, || {
            let enriched = host::enrich_batch(dir.path(), &st, st.agents.values());
            assert_eq!(enriched.len(), 800);
        });
        println!(
            "BENCH | {:44} | {:10.3} ms",
            "rs:host.enrich batch (800 agents)", ms
        );
    }

    // 3. history::codex_items incremental catch-up on 20,000-line JSONL from 99.5%
    {
        let mut rec = String::with_capacity(3_000_000);
        for i in 0..20_000 {
            rec.push_str(&format!(
                r#"{{"timestamp":"2026-12-01T00:00:00Z","type":"event_msg","payload":{{"type":"item_completed","item":{{"id":"i{i}","type":"AgentMessage","content":[{{"text":"message payload number {i} with some extra text"}}]}}}}}}"#
            ));
            rec.push('\n');
        }
        let from = rec.len() - 10_000;
        let from = rec[..from].rfind('\n').map_or(0, |p| p + 1);
        let ms = median_ms(5, || {
            let items = history::bench_codex_items(&rec, from);
            assert!(!items.is_empty());
        });
        println!(
            "BENCH | {:44} | {:10.3} ms",
            "rs:history.codex_items (20kL, tail 0.5%)", ms
        );
    }

    // 4. skills::listed with 30 skills each having a 4MB binary asset (single real path)
    {
        let user = tempfile::tempdir().unwrap();
        let blob = vec![b'x'; 4 * 1024 * 1024];
        let agents_dir = user.path().join(".agents/skills");
        let claude_dir = user.path().join(".claude/skills");
        fs::create_dir_all(&agents_dir).unwrap();
        fs::create_dir_all(&claude_dir).unwrap();
        for i in 0..30 {
            let name = format!("skill-{i:02}");
            let sd = agents_dir.join(&name);
            fs::create_dir_all(&sd).unwrap();
            fs::write(
                sd.join("SKILL.md"),
                format!("---\nname: {name}\ndescription: test skill {i}\n---\nbody\n"),
            )
            .unwrap();
            fs::write(sd.join("asset.bin"), &blob).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(&sd, claude_dir.join(&name)).unwrap();
        }
        let ms = median_ms(3, || {
            let v = skills::listed(user.path());
            assert_eq!(v["skills"].as_array().unwrap().len(), 30);
        });
        println!(
            "BENCH | {:44} | {:10.3} ms",
            "rs:skills.listed (30 skills x 4MB)", ms
        );
    }

    // 5. skills_usage::usage across 60 timelines (500 `"at"` lines each, no skill calls)
    {
        let user = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let tdir = home.path().join("timelines");
        fs::create_dir_all(&tdir).unwrap();
        let mut agents_map = serde_json::Map::new();
        let mut body = String::new();
        for j in 0..500 {
            body.push_str(&format!(r#"{{"s":{j},"e":{j},"i":{{"type":"assistant_message","at":"2026-12-01T00:00:00Z","text":"ordinary reply {j}"}}}}"#));
            body.push('\n');
        }
        for i in 0..60 {
            let id = format!("ag-{i}");
            agents_map.insert(id.clone(), json!({"provider": "antigravity"}));
            fs::write(tdir.join(format!("{id}.jsonl")), &body).unwrap();
        }
        fs::write(
            home.path().join("state.json"),
            serde_json::to_vec(&json!({"agents": agents_map})).unwrap(),
        )
        .unwrap();
        let ms = median_ms(3, || {
            let _ = fs::remove_file(home.path().join("skills-usage.json"));
            let v = skills_usage::usage(user.path(), home.path());
            assert!(v["usage"].is_object());
        });
        println!(
            "BENCH | {:44} | {:10.3} ms",
            "rs:skills_usage.usage (60 timelines)", ms
        );
    }

    // 6. provider::diff::unified_diff (10k lines, 500 scattered hunks)
    {
        let mut old = String::new();
        let mut new = String::new();
        for i in 0..10_000 {
            old.push_str(&format!("line {i} unchanged content here\n"));
            if i % 20 == 0 {
                new.push_str(&format!("line {i} CHANGED content here\n"));
            } else {
                new.push_str(&format!("line {i} unchanged content here\n"));
            }
        }
        let ms = median_ms(5, || {
            let (_, a, r) = provider::diff::unified_diff(&old, &new);
            assert_eq!((a, r), (500, 500));
        });
        println!(
            "BENCH | {:44} | {:10.3} ms",
            "rs:provider.diff (10kL / 500 hunks)", ms
        );
    }

    // 7. git::diff_files_against with 80 modified files
    {
        let repo = tempfile::tempdir().unwrap();
        let p = repo.path();
        let run_git = |args: &[&str]| {
            let status = Command::new("git")
                .current_dir(p)
                .args(args)
                .output()
                .unwrap();
            assert!(status.status.success(), "{:?}", status);
        };
        run_git(&["init", "-q"]);
        run_git(&["config", "user.email", "a@b.c"]);
        run_git(&["config", "user.name", "A"]);
        for i in 0..80 {
            fs::write(
                p.join(format!("file_{i:03}.txt")),
                format!("line1\nline2 {i}\nline3\n"),
            )
            .unwrap();
        }
        run_git(&["add", "."]);
        run_git(&["commit", "-q", "-m", "init"]);
        for i in 0..80 {
            fs::write(
                p.join(format!("file_{i:03}.txt")),
                format!("line1\nCHANGED {i}\nline3\n"),
            )
            .unwrap();
        }
        let cwd = p.to_str().unwrap().to_owned();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let ms = median_ms(3, || {
            let (files, _) = rt
                .block_on(git::bench_diff_files_against(&cwd, "HEAD"))
                .unwrap();
            assert_eq!(files.len(), 80);
        });
        println!(
            "BENCH | {:44} | {:10.3} ms",
            "rs:git.diff_files_against (80 files)", ms
        );
    }
}
