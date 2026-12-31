use super::context::{normalize_isolation, parse_spawn_context, read_attached_context_file};
use super::mcp::{OrchMcpTool, mcp_tool_request, mcp_tools};
use super::router::{
    RouteSpec, agent_route_or_default, parse_route_shorthand, resolve_route_with_quota,
    resolve_target_or_route_with_quota,
};
use super::timeouts::{effective_worker_timeout_secs, worker_timeout_secs};
use super::tree::tree_stats;
use super::*;
use crate::state::State;

mod queued_delivery;

#[test]
fn mcp_tool_schemas_stay_well_under_1kb_antigravity_limit() {
    let tools = mcp_tools(false);
    assert_eq!(tools.len(), OrchMcpTool::ALL.len());
    let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
    assert_eq!(
        names,
        vec![
            "orch_targets",
            "orch_route",
            "orch_delegate",
            "orch_status",
            "orch_wait",
            "orch_send",
            "orch_read",
            "orch_diff",
            "orch_artifacts",
            "orch_apply",
            "orch_cleanup",
            "orch_cancel",
            "orch_board",
            "orch_subagents"
        ]
    );
    for schema in &tools {
        let bytes = serde_json::to_string(schema).unwrap().len();
        assert!(
            bytes < 850,
            "MCP tool schema {} too large ({bytes} bytes)",
            schema["name"]
        );
        let desc = schema["description"].as_str().unwrap().to_ascii_lowercase();
        assert!(
            !desc.contains("coding"),
            "schema should be domain-agnostic: {desc}"
        );
    }
}

#[test]
fn isolation_depends_on_workspace_and_git_availability() {
    assert_eq!(
        normalize_isolation(Some("shared-readonly"), true),
        "shared-readonly"
    );
    assert_eq!(normalize_isolation(None, true), "worktree");
    assert_eq!(normalize_isolation(None, false), "isolated-dir");
    assert_eq!(normalize_isolation(Some("isolated"), true), "worktree");
    assert_eq!(normalize_isolation(Some("isolated"), false), "isolated-dir");
    assert_eq!(
        normalize_isolation(Some("isolated-dir"), true),
        "isolated-dir"
    );
    assert_eq!(
        normalize_isolation(Some("readonly"), true),
        "shared-readonly"
    );
    assert_eq!(normalize_isolation(Some("shared"), true), "shared-rw");
    assert_eq!(normalize_isolation(Some("shared"), false), "shared-rw");
}

#[test]
fn permission_ceiling_never_exceeds_parent_rank() {
    assert_eq!(provider::read_only_mode("codex"), "read-only");
    assert_eq!(provider::read_only_mode("claude"), "plan");
    assert_eq!(provider::read_only_mode("antigravity"), "plan");
    assert_eq!(provider::read_only_mode("grok"), "plan");
    // Parent in read-only (rank 0): child requesting bypassPermissions is clamped to plan/read-only.
    assert_eq!(
        provider::cap_mode("claude", Some("bypassPermissions"), 0),
        "plan"
    );
    assert_eq!(
        provider::cap_mode("codex", Some("full-access"), 0),
        "read-only"
    );
    // Parent in default (rank 1): child requesting bypassPermissions clamps to default / read-only.
    assert_eq!(
        provider::cap_mode("claude", Some("bypassPermissions"), 1),
        "default"
    );
    assert_eq!(
        provider::cap_mode("codex", Some("full-access"), 1),
        "read-only"
    );
    // Parent in acceptEdits (rank 2): codex full-access clamps to codex default permissions ("auto", rank 2).
    assert_eq!(provider::cap_mode("codex", Some("full-access"), 2), "auto");
    // Parent in auto (rank 3): codex full-access clamps to reviewer-guarded "auto-review" (rank 3).
    assert_eq!(
        provider::cap_mode("codex", Some("full-access"), 3),
        "auto-review"
    );
}

#[test]
fn target_resolution_supports_provider_model_and_custom_extends() {
    let cfg = json!({
        "providers": {
            "work-claude": {
                "extends": "claude",
                "enabled": true,
                "models": [
                    {"id": "claude-sonnet-test", "label": "Sonnet Test", "isDefault": true}
                ]
            },
            "disabled-codex": { "extends": "codex", "enabled": false }
        }
    });
    let (p, f, m) = resolve_target(&cfg, "work-claude:sonnet").unwrap();
    assert_eq!(
        (p.as_str(), f, m.as_deref()),
        ("work-claude", "claude", Some("claude-sonnet-test"))
    );
    let (p_raw, f_raw, m_raw) = resolve_target(&cfg, "work-claude:exact-slug").unwrap();
    assert_eq!(
        (p_raw.as_str(), f_raw, m_raw.as_deref()),
        ("work-claude", "claude", Some("exact-slug"))
    );
    let (p2, f2, _) = resolve_target(&cfg, "codex").unwrap();
    assert_eq!((p2.as_str(), f2), ("codex", "codex"));
    assert!(resolve_target(&cfg, "disabled-codex").is_err());
}

#[test]
fn agent_route_defaults_to_different_family_without_overriding_explicit_strategy() {
    assert_eq!(
        agent_route_or_default(None, None, true),
        Some(json!({"strategy": "different_family"}))
    );
    assert_eq!(
        agent_route_or_default(Some(&json!({"preferQuota": true})), None, true),
        Some(json!({"strategy": "different_family", "preferQuota": true}))
    );
    assert_eq!(
        agent_route_or_default(Some(&json!({"strategy": "any"})), None, true),
        Some(json!({"strategy": "any"}))
    );
    assert_eq!(agent_route_or_default(None, Some("codex"), true), None);
    assert_eq!(agent_route_or_default(None, None, false), None);
}

#[test]
fn ancestor_and_depth_checks_prevent_reverse_chat() {
    let mut state = State::default();
    state.agents.insert("root".into(), json!({"id":"root"}));
    state.agents.insert(
        "child".into(),
        json!({"id":"child","parentAgentId":"root","lineage":{"parentAgentId":"root","rootAgentId":"root","depth":1}}),
    );
    state.agents.insert(
        "grand".into(),
        json!({"id":"grand","parentAgentId":"child","lineage":{"parentAgentId":"child","rootAgentId":"root","depth":2}}),
    );
    assert_eq!(root_of(&state, "grand"), "root");
    assert_eq!(depth_of(&state, "grand"), 2);
    assert!(is_ancestor(&state, "grand", "child"));
    assert!(is_ancestor(&state, "grand", "root"));
    assert!(!is_ancestor(&state, "root", "grand"));
}

#[test]
fn orchestration_skill_discovery_guards_readonly_and_generates_claude_plugin() {
    let dir = tempfile::tempdir().unwrap();
    let plugin = ensure_claude_plugin(dir.path()).expect("plugin dir");
    assert!(plugin.join(".claude-plugin/plugin.json").is_file());
    assert!(plugin.join("skills/aries-orchestration/SKILL.md").is_file());
    let mcp_json: Value =
        serde_json::from_str(&fs::read_to_string(plugin.join(".mcp.json")).unwrap()).unwrap();
    assert_eq!(
        mcp_json["mcpServers"]["aries_orch"]["command"],
        dir.path().join("bin/aries").display().to_string()
    );
    assert_eq!(
        mcp_json["mcpServers"]["aries_orch"]["args"],
        json!(["mcp-orch", "--home", dir.path().display().to_string()])
    );
    // Skill & manifest are de-biased (no coding-only anchoring, no hardcoded vendor lists)
    // and explicitly respect Layer-1 native subagents.
    let skill_low = SKILL_CONTENT.to_ascii_lowercase();
    assert!(skill_low.contains("native subagent"));
    assert!(!skill_low.contains("coding agent"));
    assert!(!skill_low.contains("ordinary single-agent coding"));
    assert!(!skill_low.contains("claude, codex"));

    let mut state = State::default();
    state.agents.insert("root".into(), json!({"id":"root"}));
    state.agents.insert(
        "side".into(),
        json!({"id":"side","lineage":{"role":"side","isolation":"shared-readonly","depth":1}}),
    );
    state.agents.insert(
        "rev".into(),
        json!({"id":"rev","lineage":{"role":"reviewer","isolation":"shared-readonly","depth":1}}),
    );
    state.agents.insert(
        "deep".into(),
        json!({"id":"deep","lineage":{"role":"worker","isolation":"worktree","depth":DEFAULT_MAX_DEPTH}}),
    );
    assert!(can_orchestrate(&state, "root"));
    assert!(!can_orchestrate(&state, "side"));
    assert!(!can_orchestrate(&state, "rev"));
    assert!(!can_orchestrate(&state, "deep"));

    let hint = system_prompt_hint(dir.path(), &json!({}), &state, "root").expect("hint");
    assert!(hint.contains("aries-orchestration/SKILL.md"));
    assert!(hint.contains("aries_orch"));
    assert!(hint.to_ascii_lowercase().contains("native subagent"));
    assert!(!hint.to_ascii_lowercase().contains("single-agent coding"));
    assert!(system_prompt_hint(dir.path(), &json!({}), &state, "side").is_none());
}

#[test]
fn aries_cli_classifier_allows_safe_orchestration_and_rejects_injections() {
    use crate::policy::is_safe_aries_orch_cli;
    // Safe `aries delegate` / `aries worker` CLI calls
    assert!(is_safe_aries_orch_cli(
        "aries delegate --to codex --group g1 --label tests \"Write tests\" >/dev/null"
    ));
    assert!(is_safe_aries_orch_cli(
        "aries delegate --to codex --label w1 <<'EOF'\nWrite unit tests for auth.ts\nEOF"
    ));
    assert!(is_safe_aries_orch_cli("aries worker read w1 --tail 20"));

    // Reject shell chaining or double-EOF injection attempts
    assert!(!is_safe_aries_orch_cli(
        "aries delegate --to codex hi && rm -rf /"
    ));
    assert!(!is_safe_aries_orch_cli(
        "aries delegate --to codex <<'EOF'\nhi\nEOF\nrm -rf /\nEOF"
    ));
    assert!(!is_safe_aries_orch_cli(
        "aries delegate --to codex <<EOF\n$(rm -rf /)\nEOF"
    ));
    assert!(!is_safe_aries_orch_cli("echo ok"));
}

#[test]
fn strip_internal_fields_removes_fork_and_worker_instruction_metadata() {
    let mut record = json!({
        "id": "w1",
        "agentToken": "secret",
        "pendingHandoff": "brief",
        "forkFrom": "parent-sid",
        "forkFallbackContext": "context",
        "workerInstructions": "readonly rules",
        "timeoutBaseAt": "2026-12-11T00:00:00Z",
        "subtreeStopped": true,
        "title": "Side chat"
    });
    strip_internal_fields(&mut record);
    assert!(record.get("agentToken").is_none());
    assert!(record.get("pendingHandoff").is_none());
    assert!(record.get("forkFrom").is_none());
    assert!(record.get("forkFallbackContext").is_none());
    assert!(record.get("workerInstructions").is_none());
    assert!(record.get("timeoutBaseAt").is_none());
    assert!(record.get("subtreeStopped").is_none());
    assert_eq!(record["title"], "Side chat");
}

#[test]
fn queued_delivery_keeps_parent_waiting_without_reporting_the_active_turn() {
    let mut state = State::default();
    state
        .agents
        .insert("lead".into(), json!({"id":"lead","status":"idle"}));
    state.agents.insert(
        "child".into(),
        json!({
            "id":"child","status":"running",
            "lineage":{"parentAgentId":"lead","notifyParent":false,"wakeGroupId":"batch"}
        }),
    );
    state
        .worker_queues
        .insert("child".into(), vec![json!({"operationId":"second"})]);
    state.operations.insert(
        "second".into(),
        json!({
            "kind":"followup","phase":"queued","targetAgentId":"child","notifyParent":false
        }),
    );
    assert!(!tree::has_active_notifying_subtree(&state, "lead"));
    state.operations.get_mut("second").unwrap()["notifyParent"] = json!(true);
    for status in ["running", "idle"] {
        state.agents.get_mut("child").unwrap()["status"] = json!(status);
        let index = tree::AgentIndex::build(&state);
        assert!(index.has_active_notifying_subtree(&state, "lead"));
        assert_eq!(index.active_notifying_workers(&state, "lead"), 1);
        assert!(
            inbox::active_blocking_groups(&state, "lead")
                .0
                .contains("batch")
        );
        assert!(!tree::is_notifying_worker(&state.agents["child"]));
    }
    state.agents.get_mut("child").unwrap()["subtreeStopped"] = json!(true);
    assert!(!tree::has_active_notifying_subtree(&state, "lead"));
    state.agents.get_mut("child").unwrap()["subtreeStopped"] = json!(false);
    operation::cancel_queued_operations_for_target(&mut state, "child");
    assert!(!tree::has_active_notifying_subtree(&state, "lead"));
    assert!(inbox::active_blocking_groups(&state, "lead").0.is_empty());
}

#[tokio::test]
async fn queued_reply_waits_for_independent_artifacts_and_can_be_canceled_while_settling() {
    let dir = tempfile::tempdir().unwrap();
    let run = tempfile::tempdir().unwrap();
    std::fs::write(run.path().join("summary.txt"), "reviewed").unwrap();
    let mut state = State::default();
    state
        .agents
        .insert("lead".into(), json!({"id":"lead","status":"idle"}));
    state.agents.insert(
        "child".into(),
        json!({
            "id":"child","provider":"codex","status":"idle","parentAgentId":"lead",
            "lineage":{"parentAgentId":"lead","notifyParent":false,
                "isolation":"isolated-dir","runDir":run.path()}
        }),
    );
    let mut host = Host::new(dir.path().to_path_buf(), state).unwrap();
    host.state.operations.insert(
        "first".into(),
        json!({"id":"first","phase":"running","targetAgentId":"child","notifyParent":false}),
    );
    host.state.operations.insert(
        "second".into(),
        json!({"id":"second","phase":"queued","targetAgentId":"child","notifyParent":true}),
    );
    host.state.worker_queues.insert(
        "child".into(),
        vec![json!({"operationId":"second","text":"review"})],
    );
    let shared: Shared = std::rc::Rc::new(std::cell::RefCell::new(host));
    let tasks = tokio::task::LocalSet::new();
    tasks
        .run_until(async {
            on_finished(&shared, "child", &Outcome::Completed, Some("done"));
            delivery_finish::drain_worker_queue(&shared, "child");
            let mut host = shared.borrow_mut();
            assert_eq!(host.state.operations["first"]["phase"], "settling");
            assert_eq!(host.state.agents["child"]["lineage"]["settling"], true);
            assert_eq!(host.state.operations["second"]["phase"], "queued");
            assert!(tree::has_active_notifying_subtree(&host.state, "lead"));
            operation::cancel_queued_operations_for_target(&mut host.state, "child");
            assert!(!tree::has_active_notifying_subtree(&host.state, "lead"));
        })
        .await;
    tasks.await;
    let host = shared.borrow();
    assert_eq!(host.state.operations["first"]["phase"], "completed");
    assert_eq!(
        host.state.operations["first"]["artifacts"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(host.state.agents["child"]["lineage"]["settling"].is_null());
    assert!(!host.orch.settling_workers.contains("child"));
    assert!(!host.state.inbox.contains_key("lead"));
}

#[test]
fn is_collaboration_stopped_honors_internal_subtree_stopped_barrier() {
    let mut state = State::default();
    state.agents.insert("root".into(), json!({"id": "root"}));
    state.agents.insert(
        "worker".into(),
        json!({
            "id": "worker",
            "parentAgentId": "root",
            "subtreeStopped": true,
            "lineage": {"parentAgentId": "root", "rootAgentId": "root", "visibility": "supervised"}
        }),
    );
    state.agents.insert(
        "grandchild".into(),
        json!({
            "id": "grandchild",
            "parentAgentId": "worker",
            "lineage": {"parentAgentId": "worker", "rootAgentId": "root", "visibility": "supervised"}
        }),
    );
    assert!(!is_collaboration_stopped(&state, "root"));
    assert!(is_collaboration_stopped(&state, "worker"));
    assert!(is_collaboration_stopped(&state, "grandchild"));
}

#[test]
fn mode_for_rank_inherits_parent_permission_tier_across_providers() {
    assert_eq!(provider::mode_for_rank("claude", 4), "bypassPermissions");
    assert_eq!(provider::mode_for_rank("codex", 4), "full-access");
    assert_eq!(provider::mode_for_rank("gemini", 4), "yolo");
    assert_eq!(provider::mode_for_rank("codex", 3), "auto-review");
    assert_eq!(provider::mode_for_rank("claude", 3), "auto");
    assert_eq!(provider::mode_for_rank("claude", 2), "acceptEdits");
    assert_eq!(provider::mode_for_rank("codex", 2), "auto");
    assert_eq!(provider::mode_for_rank("codex", 0), "read-only");
    assert_eq!(provider::mode_for_rank("claude", 0), "plan");

    // Handoff preserves permission tier >= 2 across providers instead of dropping to default.
    assert_eq!(
        provider::inherit_handoff_mode("antigravity", 3, false),
        "auto"
    );
    assert_eq!(
        provider::inherit_handoff_mode("gemini", 3, false),
        "autoEdit"
    );
    assert_eq!(
        provider::inherit_handoff_mode("antigravity", 2, false),
        "acceptEdits"
    );
    assert_eq!(
        provider::inherit_handoff_mode("codex", 4, false),
        "full-access"
    );
    assert_eq!(provider::inherit_handoff_mode("claude", 0, true), "auto");
    assert_eq!(provider::inherit_handoff_mode("claude", 0, false), "plan");
}

#[test]
fn read_only_reviews_remain_restricted_and_worktrees_keep_provider_approvals() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = State::default();
    state.agents.insert(
        "root".into(),
        json!({"id":"root","provider":"claude","cwd":"/repo","currentModeId":"auto"}),
    );
    state.agents.insert(
        "side".into(),
        json!({
            "id":"side","parentAgentId":"root","provider":"antigravity","cwd":"/repo","currentModeId":"plan",
            "lineage":{"parentAgentId":"root","rootAgentId":"root","role":"side","visibility":"supervised","isolation":"shared-readonly","depth":1}
        }),
    );
    state.agents.insert(
        "wt".into(),
        json!({
            "id":"wt","parentAgentId":"root","provider":"claude","cwd":"/wt/1","currentModeId":"acceptEdits",
            "lineage":{"parentAgentId":"root","rootAgentId":"root","role":"worker","visibility":"supervised","isolation":"worktree","worktreeDir":"/wt/1","depth":1}
        }),
    );

    // Parent: regular `echo ok` MUST still ask the user; `aries delegate` auto-allows.
    assert!(
        auto_answer_permission_in(
            dir.path(),
            &state,
            "root",
            &json!({"kind":"tool","name":"Bash","detail":{"type":"shell","command":"echo ok"}})
        )
        .is_none()
    );
    assert_eq!(
        auto_answer_permission_in(
            dir.path(),
            &state,
            "root",
            &json!({"kind":"tool","name":"Bash","detail":{"type":"shell","command":"aries delegate --to codex \"do x\""}})
        )
        .unwrap()["behavior"],
        "allow"
    );

    // /btw side chat (zero-popup hard read-only contract across all providers):
    // structured reads & strictly read-only inspection shell auto-allow; writes,
    // ExitPlanMode, and mutating/unverified shell auto-deny (NEVER pop up); `question` still asks.
    assert_eq!(
        auto_answer_permission_in(
            dir.path(),
            &state,
            "side",
            &json!({"kind":"tool","name":"read_file","detail":{"type":"read","filePath":"/repo/a.ts"}})
        )
        .unwrap()["behavior"],
        "allow"
    );
    assert_eq!(
        auto_answer_permission_in(
            dir.path(),
            &state,
            "side",
            &json!({"kind":"tool","name":"shell","detail":{"type":"shell","command":"git log -n 5"}})
        )
        .unwrap()["behavior"],
        "allow"
    );
    assert_eq!(
        auto_answer_permission_in(
            dir.path(),
            &state,
            "side",
            &json!({"kind":"tool","name":"shell","detail":{"type":"shell","command":"git log -n 5 && git stash drop"}})
        )
        .unwrap()["behavior"],
        "deny"
    );
    assert_eq!(
        auto_answer_permission_in(
            dir.path(),
            &state,
            "side",
            &json!({"kind":"tool","name":"Edit","detail":{"type":"edit","filePath":"/repo/a.ts"}})
        )
        .unwrap()["behavior"],
        "deny"
    );
    assert_eq!(
        auto_answer_permission_in(
            dir.path(),
            &state,
            "side",
            &json!({"kind":"plan","name":"ExitPlanMode"})
        )
        .unwrap()["behavior"],
        "deny"
    );
    assert!(
        auto_answer_permission_in(
            dir.path(),
            &state,
            "side",
            &json!({"kind":"question","name":"AskUserQuestion"})
        )
        .is_none()
    );

    for request in [
        json!({"kind":"tool","name":"Edit","detail":{"type":"edit","filePath":"/wt/1/src/a.ts"}}),
        json!({"kind":"tool","name":"Bash","detail":{"type":"shell","command":"cargo test --workspace","cwd":"/wt/1"}}),
        json!({"kind":"tool","name":"Edit","detail":{"type":"edit","filePath":"/repo/outside.ts"}}),
        json!({"kind":"tool","name":"Bash","detail":{"type":"shell","command":"git push origin main","cwd":"/wt/1"}}),
    ] {
        assert!(auto_answer_permission_in(dir.path(), &state, "wt", &request).is_none());
    }
}

#[test]
fn resolve_target_matches_normalized_model_names_and_lists_targets() {
    let cfg = json!({
        "providers": {
            "codex": {
                "enabled": true,
                "models": [
                    {"id": "auto/gpt-6-astra", "label": "GPT 6 Astra", "isDefault": true},
                    {"id": "teable-ai-gateway/gpt-6.2-astra", "label": "GPT 6.2 Astra", "isDefault": false}
                ]
            }
        }
    });
    let (p, f, m) = resolve_target(&cfg, "GPT 6.2 Astra").unwrap();
    assert_eq!(
        (p.as_str(), f, m.as_deref()),
        ("codex", "codex", Some("teable-ai-gateway/gpt-6.2-astra"))
    );
    let (_, _, m2) = resolve_target(&cfg, "codex:gpt-6.2-astra").unwrap();
    assert_eq!(m2.as_deref(), Some("teable-ai-gateway/gpt-6.2-astra"));
    let (_, _, m3) = resolve_target(&cfg, "6.2 astra").unwrap();
    assert_eq!(m3.as_deref(), Some("teable-ai-gateway/gpt-6.2-astra"));

    let listed = list_targets(&cfg);
    let codex_entry = listed["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["provider"] == "codex")
        .expect("codex entry");
    assert_eq!(codex_entry["family"], "codex");
    assert_eq!(codex_entry["enabled"], true);
    assert!(codex_entry["signedIn"].is_boolean());
    assert_eq!(codex_entry["capabilities"]["hasReadOnlySandbox"], true);
    assert_eq!(codex_entry["capabilities"]["supportsMcp"], true);
}

#[test]
fn worker_timeout_secs_respects_per_worker_config_and_zero_disable() {
    let default_cfg = json!({});
    let custom_cfg = json!({"orchestration": {"workerTimeoutSecs": 600}});
    let disabled_cfg = json!({"orchestration": {"workerTimeoutSecs": 0}});

    let plain_worker = json!({"id": "w1", "lineage": {"role": "worker"}});
    assert_eq!(
        worker_timeout_secs(&default_cfg, &plain_worker),
        DEFAULT_WORKER_TIMEOUT_SECS
    );
    assert_eq!(worker_timeout_secs(&custom_cfg, &plain_worker), 600);
    assert_eq!(worker_timeout_secs(&disabled_cfg, &plain_worker), 0);

    let override_worker = json!({"id": "w2", "lineage": {"role": "worker", "timeoutSecs": 45}});
    assert_eq!(worker_timeout_secs(&custom_cfg, &override_worker), 45);

    let disabled_worker = json!({"id": "w3", "lineage": {"role": "worker", "timeoutSecs": 0}});
    assert_eq!(worker_timeout_secs(&custom_cfg, &disabled_worker), 0);
}

#[test]
fn effective_worker_timeout_ignores_agent_managed_override_and_skill_omits_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = State::default();
    state
        .agents
        .insert("root".into(), json!({"id": "root", "status": "idle"}));

    let agent_worker = json!({
        "id": "w-agent",
        "parentAgentId": "root",
        "lineage": {
            "parentAgentId": "root",
            "rootAgentId": "root",
            "role": "worker",
            "managedBy": "agent",
            "timeoutSecs": 900
        }
    });
    let user_worker = json!({
        "id": "w-user",
        "parentAgentId": "root",
        "lineage": {
            "parentAgentId": "root",
            "rootAgentId": "root",
            "role": "worker",
            "managedBy": "user",
            "timeoutSecs": 45
        }
    });
    state.agents.insert("w-agent".into(), agent_worker.clone());
    state.agents.insert("w-user".into(), user_worker.clone());

    let default_cfg = json!({});
    let hour_cfg = json!({"orchestration": {"workerTimeoutSecs": 3600}});
    let off_cfg = json!({"orchestration": {"workerTimeoutSecs": 0}});

    // Agent-managed non-automation workers must follow user config, never a persisted/guessed 900s.
    assert_eq!(
        effective_worker_timeout_secs(dir.path(), &default_cfg, &state, &agent_worker),
        DEFAULT_WORKER_TIMEOUT_SECS
    );
    assert_eq!(
        effective_worker_timeout_secs(dir.path(), &hour_cfg, &state, &agent_worker),
        3600
    );
    assert_eq!(
        effective_worker_timeout_secs(dir.path(), &off_cfg, &state, &agent_worker),
        0
    );

    // Direct/user-managed per-worker overrides remain honored.
    assert_eq!(
        effective_worker_timeout_secs(dir.path(), &hour_cfg, &state, &user_worker),
        45
    );

    // Older automation workers with stale LLM-supplied `lineage.timeoutSecs` must also
    // resolve from the schedule policy + user Settings identically to freshly spawned workers.
    for (sched_id, policy_json, stale_worker_timeout, cfg, expected) in [
        (
            "sched-uncapped",
            json!({"allowOrchestration": true, "workerTimeoutSecs": 0}),
            900u64,
            &hour_cfg,
            3600u64,
        ),
        (
            "sched-explicit-longer",
            json!({"allowOrchestration": true, "workerTimeoutSecs": 1800}),
            900u64,
            &json!({"orchestration": {"workerTimeoutSecs": 900}}),
            1800u64,
        ),
        (
            "sched-explicit-short",
            json!({"allowOrchestration": true, "workerTimeoutSecs": 45}),
            900u64,
            &hour_cfg,
            45u64,
        ),
        (
            "sched-default-cap",
            json!({"allowOrchestration": true}),
            300u64,
            &hour_cfg,
            crate::schedule::DEFAULT_AUTOMATION_WORKER_TIMEOUT_SECS,
        ),
    ] {
        let root_id = format!("root-{sched_id}");
        let worker_id = format!("worker-{sched_id}");
        state.schedules.insert(
            sched_id.into(),
            json!({
                "id": sched_id,
                "name": sched_id,
                "orchestration": policy_json,
            }),
        );
        state.agents.insert(
            root_id.clone(),
            json!({
                "id": root_id,
                "status": "idle",
                "labels": {"aries.schedule-id": sched_id},
            }),
        );
        let auto_worker = json!({
            "id": worker_id,
            "parentAgentId": root_id,
            "lineage": {
                "parentAgentId": root_id,
                "rootAgentId": root_id,
                "role": "worker",
                "managedBy": "agent",
                "timeoutSecs": stale_worker_timeout
            }
        });
        state.agents.insert(worker_id, auto_worker.clone());
        assert_eq!(
            effective_worker_timeout_secs(dir.path(), cfg, &state, &auto_worker),
            expected,
            "automation {sched_id} should ignore stale LLM timeoutSecs={stale_worker_timeout}"
        );
    }

    assert!(
        !SKILL_CONTENT.contains("--timeout"),
        "SKILL_CONTENT should not encourage agents to pass --timeout"
    );
}

#[test]
fn tree_stats_rolls_up_workers_cost_and_duration_and_omits_single_chats() {
    let mut state = State::default();
    state.agents.insert(
        "root".into(),
        json!({
            "id": "root",
            "status": "idle",
            "lastUsage": {"totalCostUsd": 0.12},
            "totalDurationMs": 5_000,
        }),
    );
    // Single-agent conversation has no `orchStats`.
    assert!(tree_stats(&state, "root").is_none());

    state.agents.insert(
        "w1".into(),
        json!({
            "id": "w1",
            "parentAgentId": "root",
            "status": "idle",
            "lastUsage": {"totalCostUsd": 0.08},
            "totalDurationMs": 3_000,
            "lineage": {"parentAgentId": "root", "rootAgentId": "root", "role": "worker", "visibility": "supervised"}
        }),
    );
    state.agents.insert(
        "w2".into(),
        json!({
            "id": "w2",
            "parentAgentId": "w1",
            "status": "running",
            "totalDurationMs": 1_000,
            "lineage": {"parentAgentId": "w1", "rootAgentId": "root", "role": "reviewer", "visibility": "supervised"}
        }),
    );
    // Archived and promoted children must NOT be counted in root's rollup.
    state.agents.insert(
        "archived".into(),
        json!({
            "id": "archived",
            "parentAgentId": "root",
            "status": "idle",
            "archivedAt": "2026-01-01T00:00:00Z",
            "lastUsage": {"totalCostUsd": 9.99},
            "totalDurationMs": 99_000,
            "lineage": {"parentAgentId": "root", "rootAgentId": "root", "role": "worker", "visibility": "supervised"}
        }),
    );
    state.agents.insert(
        "promoted".into(),
        json!({
            "id": "promoted",
            "parentAgentId": "root",
            "status": "running",
            "lastUsage": {"totalCostUsd": 5.0},
            "lineage": {"parentAgentId": "root", "rootAgentId": "root", "role": "worker", "visibility": "promoted"}
        }),
    );

    let stats = tree_stats(&state, "root").expect("rollup stats");
    assert_eq!(stats["totalWorkers"], 2);
    assert_eq!(stats["activeWorkers"], 1);
    assert_eq!(stats["totalCostUsd"], 0.2);
    assert_eq!(stats["totalDurationMs"], 9_000);
}

#[test]
fn last_turn_reply_combines_multiple_assistant_messages() {
    let dir = tempfile::tempdir().unwrap();
    let mut tl = crate::timeline::Timeline::load(dir.path().join("tl.jsonl")).unwrap();
    tl.push(&json!({"type": "user_message", "text": "Review changes"}));
    tl.push(&json!({"type": "assistant_message", "text": "Finding 1: race condition in foo.rs"}));
    tl.push(&json!({"type": "tool_call", "name": "read_file"}));
    tl.push(&json!({"type": "assistant_message", "text": "Summary: please fix Finding 1."}));
    let joined = tl.last_turn_reply().unwrap();
    assert!(joined.contains("Finding 1: race condition in foo.rs"));
    assert!(joined.contains("Summary: please fix Finding 1."));
}

#[test]
fn copy_isolated_dir_artifacts_noclobber_prevents_concurrent_overwrite() {
    use std::sync::{Arc, Barrier};
    for iter in 0..20 {
        let tmp = tempfile::tempdir().unwrap();
        let run_a = tmp.path().join("run_a");
        let run_b = tmp.path().join("run_b");
        let target = tmp.path().join("workspace");
        fs::create_dir_all(&run_a).unwrap();
        fs::create_dir_all(&run_b).unwrap();
        fs::create_dir_all(&target).unwrap();
        let content_a = format!("winner-a-iter-{iter}\n");
        let content_b = format!("winner-b-iter-{iter}\n");
        fs::write(run_a.join("report.md"), &content_a).unwrap();
        fs::write(run_b.join("report.md"), &content_b).unwrap();

        let barrier = Arc::new(Barrier::new(2));
        let ba = Arc::clone(&barrier);
        let ta = target.clone();
        let h1 = std::thread::spawn(move || {
            ba.wait();
            copy_isolated_dir_artifacts(&run_a, &ta, None, false)
        });
        let bb = Arc::clone(&barrier);
        let tb = target.clone();
        let h2 = std::thread::spawn(move || {
            bb.wait();
            copy_isolated_dir_artifacts(&run_b, &tb, None, false)
        });
        let r1 = h1.join().unwrap();
        let r2 = h2.join().unwrap();

        // Exactly one writer must win and the other must fail with a conflict error
        // without silently clobbering the winner's file.
        assert_ne!(
            r1.is_ok(),
            r2.is_ok(),
            "iter {iter}: expected one Ok and one Err, got r1={r1:?} r2={r2:?}"
        );
        let final_text = fs::read_to_string(target.join("report.md")).unwrap();
        if r1.is_ok() {
            assert_eq!(final_text, content_a);
            let err = r2.unwrap_err();
            assert!(err.contains("already exist"), "unexpected err: {err}");
        } else {
            assert_eq!(final_text, content_b);
            let err = r1.unwrap_err();
            assert!(err.contains("already exist"), "unexpected err: {err}");
        }
    }
}

#[cfg(unix)]
#[test]
fn meta_router_strategies_quota_capabilities_and_opt_in_fallback() {
    let cfg = json!({
        "providers": {
            "claude": {
                "enabled": true,
                "command": ["/bin/sh"],
                "env": {"ANTHROPIC_API_KEY": "k1"},
                "models": [{"id": "claude-main", "label": "Claude Main", "isDefault": true}]
            },
            "work-claude": {
                "extends": "claude",
                "enabled": true,
                "command": ["/bin/sh"],
                "env": {"ANTHROPIC_API_KEY": "k2"},
                "models": [{"id": "claude-work", "label": "Claude Work", "isDefault": true}]
            },
            "codex": {
                "enabled": true,
                "command": ["/bin/sh"],
                "env": {"OPENAI_API_KEY": "k3"},
                "models": [{"id": "codex-default", "label": "Codex Default", "isDefault": true}]
            },
            "custom-codex": {
                "extends": "codex",
                "enabled": true,
                "command": ["/bin/sh"],
                "env": {"OPENAI_API_KEY": "k4"},
                "models": [{"id": "codex-alt", "label": "Codex Alt", "isDefault": true}]
            },
            "grok": {
                "enabled": true,
                "command": ["/bin/sh"],
                "env": {"XAI_API_KEY": "k5"},
                "models": [{"id": "grok-1", "label": "Grok 1", "isDefault": true}]
            },
            "antigravity": { "enabled": false },
            "disabled-codex": {
                "extends": "codex",
                "enabled": false,
                "command": ["/bin/sh"]
            },
            "unsigned-claude": {
                "extends": "claude",
                "enabled": true,
                "command": ["/bin/sh"],
                "env": {"CLAUDE_CONFIG_DIR": "/nonexistent-aries-test-dir-for-unsigned"}
            }
        }
    });

    // 1. `different_provider` from `work-claude` excludes ONLY `work-claude`, allowing `claude` (same family).
    let diff_prov = resolve_route_with_quota(
        &cfg,
        Some("work-claude"),
        &RouteSpec {
            strategy: "different_provider".into(),
            exclude_providers: vec!["codex".into(), "custom-codex".into(), "grok".into()],
            ..Default::default()
        },
        |_| None,
    )
    .unwrap();
    assert_eq!(diff_prov.provider, "claude");
    assert_eq!(diff_prov.family, "claude");
    assert!(!diff_prov.used_fallback);

    // 2. `different_family` from `work-claude` (custom extends of claude) excludes ALL claude-family accounts!
    let diff_fam = resolve_route_with_quota(
        &cfg,
        Some("work-claude"),
        &RouteSpec {
            strategy: "different_family".into(),
            ..Default::default()
        },
        |_| None,
    )
    .unwrap();
    assert_ne!(diff_fam.family, "claude");
    assert!(diff_fam.reason.contains("different_family"));
    assert!(!diff_fam.used_fallback);

    // 3. `preferQuota`: ranks highest minimum remaining % across windows first;
    //    providers without cached quota rank neutrally at 50% (beating low-quota 10%, losing to 82%).
    let quota_fn = |prov: &str| -> Option<Value> {
        match prov {
            "codex" => Some(json!({
                "windows": [
                    {"id": "5h", "usedPct": 90.0},
                    {"id": "weekly", "usedPct": 20.0}
                ]
            })),
            "custom-codex" => Some(json!({
                "windows": [
                    {"id": "5h", "usedPct": 18.0},
                    {"id": "weekly", "usedPct": 12.0}
                ]
            })),
            "grok" => None, // No cached quota -> neutral 50%
            _ => None,
        }
    };
    let best_quota = resolve_route_with_quota(
        &cfg,
        Some("work-claude"),
        &RouteSpec {
            strategy: "different_family".into(),
            prefer_quota: true,
            ..Default::default()
        },
        quota_fn,
    )
    .unwrap();
    assert_eq!(best_quota.provider, "custom-codex");
    assert_eq!(best_quota.model.as_deref(), Some("codex-alt"));
    assert!(
        best_quota.reason.contains("82%"),
        "expected 82% min remaining quota in reason: {}",
        best_quota.reason
    );

    // Exclude `custom-codex` (82%): `grok` (no cached quota = neutral 50%) MUST beat `codex` (10% min remaining)!
    let neutral_beats_low = resolve_route_with_quota(
        &cfg,
        Some("work-claude"),
        &RouteSpec {
            strategy: "different_family".into(),
            prefer_quota: true,
            exclude_providers: vec!["custom-codex".into()],
            ..Default::default()
        },
        quota_fn,
    )
    .unwrap();
    assert_eq!(neutral_beats_low.provider, "grok");

    // 4. `requireCapabilities`: filters strictly against provider::capabilities(family).
    let need_rewind = resolve_route_with_quota(
        &cfg,
        Some("codex"),
        &RouteSpec {
            strategy: "different_family".into(),
            require_capabilities: vec!["canRewindFiles".into()],
            ..Default::default()
        },
        |_| None,
    )
    .unwrap();
    assert_eq!(need_rewind.family, "claude");

    let need_sandbox = resolve_route_with_quota(
        &cfg,
        Some("claude"),
        &RouteSpec {
            strategy: "different_family".into(),
            require_capabilities: vec!["hasReadOnlySandbox".into()],
            ..Default::default()
        },
        |_| None,
    )
    .unwrap();
    assert_eq!(need_sandbox.family, "codex");

    // 5. Unsatisfiable route WITHOUT fallback MUST fail (zero silent fallback).
    let no_fb = resolve_route_with_quota(
        &cfg,
        Some("claude"),
        &RouteSpec {
            strategy: "different_family".into(),
            require_capabilities: vec!["canRewindFiles".into()],
            ..Default::default()
        },
        |_| None,
    );
    assert!(
        no_fb.is_err(),
        "must not silently fall back when fallback is absent"
    );

    // 6. Same unsatisfiable route WITH opt-in `fallback` skips disabled entries and picks first ready fallback.
    let with_fb = resolve_route_with_quota(
        &cfg,
        Some("claude"),
        &RouteSpec {
            strategy: "different_family".into(),
            require_capabilities: vec!["canRewindFiles".into()],
            fallback: vec!["disabled-codex".into(), "custom-codex:codex-alt".into()],
            ..Default::default()
        },
        |_| None,
    )
    .unwrap();
    assert_eq!(with_fb.provider, "custom-codex");
    assert_eq!(with_fb.model.as_deref(), Some("codex-alt"));
    assert!(with_fb.used_fallback);
    assert!(with_fb.reason.contains("fallback"));

    // 7. Explicit `to` + opt-in `route.fallback` falls back ONLY when fallback is explicitly provided.
    let disabled_no_fb = resolve_target_or_route_with_quota(
        &cfg,
        Some("claude"),
        Some("disabled-codex"),
        None,
        false,
        |_| None,
    );
    assert!(disabled_no_fb.is_err());

    let (fb_p, fb_f, _, fb_m, fb_reason, fb_used, _) = resolve_target_or_route_with_quota(
        &cfg,
        Some("claude"),
        Some("disabled-codex"),
        Some(&json!({"fallback": ["codex"]})),
        false,
        |_| None,
    )
    .unwrap();
    assert_eq!(
        (fb_p.as_str(), fb_f, fb_m.as_deref()),
        ("codex", "codex", Some("codex-default"))
    );
    assert!(fb_used);
    assert!(fb_reason.unwrap().contains("fallback"));

    // 8. Signed-in candidates preferred over unsigned candidates even when unsigned has high quota.
    if std::env::var("ANTHROPIC_API_KEY").is_err()
        && std::env::var("ANTHROPIC_AUTH_TOKEN").is_err()
        && std::env::var("ANTHROPIC_BASE_URL").is_err()
    {
        let signed_pref = resolve_route_with_quota(
            &cfg,
            Some("codex"),
            &RouteSpec {
                strategy: "different_family".into(),
                prefer_quota: true,
                exclude_providers: vec!["grok".into(), "work-claude".into()],
                ..Default::default()
            },
            |p| match p {
                "unsigned-claude" => Some(json!({"windows": [{"id": "5h", "usedPct": 1.0}]})),
                "claude" => Some(json!({"windows": [{"id": "5h", "usedPct": 70.0}]})),
                _ => None,
            },
        )
        .unwrap();
        assert_eq!(signed_pref.provider, "claude");
    }
}

#[test]
fn route_shorthand_parses_directives_and_rejects_unknown_tokens() {
    assert_eq!(parse_route_shorthand("codex").unwrap(), None);
    let s1 = parse_route_shorthand("route:different_provider")
        .unwrap()
        .unwrap();
    assert_eq!(s1.strategy, "different_provider");
    assert!(!s1.prefer_quota);

    let s2 = parse_route_shorthand(
        "route:different_family+prefer_quota,cap:enforcesReadOnly,fallback:codex",
    )
    .unwrap()
    .unwrap();
    assert_eq!(s2.strategy, "different_family");
    assert!(s2.prefer_quota);
    assert_eq!(s2.require_capabilities, vec!["enforcesReadOnly"]);
    assert_eq!(s2.fallback, vec!["codex"]);

    assert!(parse_route_shorthand("route:").is_err());
    assert!(parse_route_shorthand("route:unknown_mode").is_err());
    assert!(crate::policy::is_safe_aries_orch_cli(
        "aries delegate --route different_family --prefer-quota --require enforcesReadOnly --fallback codex --context clean --attach README.md --no-notify \"Check\""
    ));
}

#[cfg(unix)]
#[test]
fn context_file_attachment_validates_allowed_roots_and_blocks_traversal() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    let ws = tmp.path().join("workspace");
    let outside = tmp.path().join("outside");
    let board_shared = board_shared_dir(&home, "root-1");
    let board_run = board_runs_dir(&home, "root-1").join("w1");
    let other_board = board_shared_dir(&home, "root-other");
    for d in [&ws, &outside, &board_shared, &board_run, &other_board] {
        fs::create_dir_all(d).unwrap();
    }
    fs::write(ws.join("notes.md"), "Workspace note content").unwrap();
    fs::write(board_shared.join("shared.md"), "Shared board content").unwrap();
    fs::write(board_run.join("draft.md"), "Isolated run draft").unwrap();
    fs::write(outside.join("secret.txt"), "TOP SECRET").unwrap();
    fs::write(other_board.join("other.md"), "OTHER BOARD SECRET").unwrap();
    std::os::unix::fs::symlink(outside.join("secret.txt"), ws.join("leak.txt")).unwrap();

    let ws_str = ws.to_str().unwrap();
    // Allowed: relative inside workspace, abs inside board/shared, abs inside board/runs
    let ok_ws = read_attached_context_file(&home, "root-1", ws_str, "notes.md").unwrap();
    assert!(ok_ws.contains("Workspace note content"));
    let ok_shared = read_attached_context_file(
        &home,
        "root-1",
        ws_str,
        board_shared.join("shared.md").to_str().unwrap(),
    )
    .unwrap();
    assert!(ok_shared.contains("Shared board content"));
    let ok_run = read_attached_context_file(
        &home,
        "root-1",
        ws_str,
        board_run.join("draft.md").to_str().unwrap(),
    )
    .unwrap();
    assert!(ok_run.contains("Isolated run draft"));

    // Rejected: .. traversal, absolute outside path, symlink escape, other conversation's board
    assert!(read_attached_context_file(&home, "root-1", ws_str, "../outside/secret.txt").is_err());
    assert!(
        read_attached_context_file(
            &home,
            "root-1",
            ws_str,
            outside.join("secret.txt").to_str().unwrap()
        )
        .is_err()
    );
    assert!(read_attached_context_file(&home, "root-1", ws_str, "leak.txt").is_err());
    assert!(
        read_attached_context_file(
            &home,
            "root-1",
            ws_str,
            other_board.join("other.md").to_str().unwrap()
        )
        .is_err()
    );
}

#[test]
fn mcp_schema_stays_compact_and_includes_apply_and_cleanup() {
    let tools = mcp_tools(false);
    let by_name = |name: &str| {
        tools
            .iter()
            .find(|t| t["name"] == name)
            .unwrap_or_else(|| panic!("missing tool {name}"))
    };
    let apply = by_name("orch_apply");
    let cleanup = by_name("orch_cleanup");
    let subagents = by_name("orch_subagents");
    assert_eq!(
        cleanup["inputSchema"]["properties"]["force"]["type"],
        "boolean"
    );
    assert_eq!(
        apply["inputSchema"]["properties"]["workerId"]["type"],
        "string"
    );
    assert_eq!(
        subagents["inputSchema"]["properties"]["op"]["type"],
        "string"
    );
    for tool in &tools {
        let serialized = serde_json::to_string(tool).unwrap();
        assert!(
            serialized.len() < 850,
            "mcp tool {} exceeded 850 bytes: {} bytes",
            tool["name"],
            serialized.len()
        );
        assert!(
            tool["inputSchema"]["properties"]
                .get("timeoutSecs")
                .is_none(),
            "mcp tool {} must not expose timeoutSecs",
            tool["name"]
        );
    }
}

#[test]
fn readonly_policy_allows_echo_and_regex_sed_while_blocking_writes() {
    use crate::policy::{is_safe_aries_orch_cli, is_safe_readonly_shell};
    assert!(is_safe_readonly_shell(
        r#"ls -d node_modules/foo 2>/dev/null || echo "NOT INSTALLED""#
    ));
    assert!(is_safe_aries_orch_cli("aries subagent list --json"));
    assert!(is_safe_aries_orch_cli("aries subagent delete --all --json"));
    assert_eq!(
        mcp_tool_request("orch_subagents", "tok-s", &json!({"op": "list"}), false)
            .unwrap()
            .1,
        json!({"type": "agent.provider_subagents.list.request", "token": "tok-s"})
    );
    assert_eq!(
        mcp_tool_request(
            "orch_subagents",
            "tok-s",
            &json!({"op": "delete", "itemId": "call-1"}),
            false,
        )
        .unwrap()
        .1,
        json!({
            "type": "agent.provider_subagents.delete.request",
            "token": "tok-s",
            "subagentId": "call-1",
            "subagentIds": Value::Null,
            "all": false,
            "force": false
        })
    );
    assert_eq!(
        mcp_tool_request("orch_subagents", "tok-s", &json!({"op": "cleanup"}), false)
            .unwrap()
            .1,
        json!({
            "type": "agent.provider_subagents.delete.request",
            "token": "tok-s",
            "subagentId": Value::Null,
            "subagentIds": Value::Null,
            "all": true,
            "force": false
        })
    );
    assert!(is_safe_readonly_shell(
        r#"cd /tmp/diffs && sed -n '/diff --git a\/foo.ts/,$p' review.diff | sed -n '1,200p'"#
    ));
    assert!(is_safe_readonly_shell("sed -n '/start/,/end/p' foo.txt"));
    assert!(!is_safe_readonly_shell("sed -n '1p;w /tmp/leak' foo.txt"));
    assert!(!is_safe_readonly_shell("sed -i 's/a/b/' foo.txt"));
    assert!(!is_safe_readonly_shell("sed -n 's/a/b/e' foo.txt"));
    assert!(!is_safe_readonly_shell("echo hi > /tmp/file"));
    assert!(is_safe_aries_orch_cli("aries worker apply w1 --json"));
    assert!(is_safe_aries_orch_cli("aries worker cleanup w1 --force"));
}

#[test]
fn last_turn_interruption_detects_policy_denial_and_ignores_recovered_turns() {
    let dir = tempfile::tempdir().unwrap();
    let mut tl = crate::timeline::Timeline::load(dir.path().join("tl.jsonl")).unwrap();
    tl.push(&json!({"type": "user_message", "text": "Review changes"}));
    tl.push(&json!({"type": "assistant_message", "text": "First, the full patch."}));
    tl.push(&json!({
        "type": "tool_call",
        "name": "sed",
        "status": "failed",
        "error": "permission check failed for unsandboxed \"sed -n ...\""
    }));
    let detail = tl
        .last_turn_interruption_detail()
        .expect("should preserve interruption classification");
    assert!(detail.message.contains("permission check failed"));
    assert_eq!(detail.kind, crate::timeline::InterruptionKind::PolicyDenied);

    // Once a subsequent assistant message follows, the turn recovered cleanly.
    tl.push(&json!({"type": "assistant_message", "text": "Review complete: 0 P0, 1 P2."}));
    assert!(tl.last_turn_interruption_detail().is_none());

    // A succeeded tool call whose output merely mentions "permission check failed" must NOT trip interruption.
    tl.push(&json!({"type": "user_message", "text": "Read test log"}));
    tl.push(&json!({
        "type": "tool_call",
        "name": "read_file",
        "status": "completed",
        "detail": {"output": "assert!(err.contains(\"permission check failed\"));"}
    }));
    assert!(tl.last_turn_interruption_detail().is_none());
}

#[test]
fn structured_policy_denial_is_primary_over_provider_error_wording() {
    let dir = tempfile::tempdir().unwrap();
    let mut tl = crate::timeline::Timeline::load(dir.path().join("tl.jsonl")).unwrap();
    tl.push(&json!({"type": "user_message", "text": "Inspect the diff"}));
    tl.push(&json!({
        "type": "policy_denied",
        "tool": "run_command",
        "reason": "policy_denied",
        "message": "The assigned read-only profile rejected this request"
    }));
    let detail = tl
        .last_turn_interruption_detail()
        .expect("structured denial should classify the turn");
    assert_eq!(detail.kind, crate::timeline::InterruptionKind::PolicyDenied);
    assert_eq!(
        detail.message,
        "The assigned read-only profile rejected this request"
    );

    // A provider may deny one tool and then complete the same turn with a
    // compliant answer. That is a successful turn, not an interruption to
    // recover again.
    tl.push(&json!({
        "type": "assistant_message",
        "text": "I inspected the available metadata without running that command."
    }));
    assert!(tl.last_turn_interruption_detail().is_none());
}

#[tokio::test]
async fn worktree_changes_already_in_target_detects_manual_apply() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let wt = tmp.path().join("wt");
    fs::create_dir_all(&repo).unwrap();
    let git_ok = |cwd: &Path, args: &[&str]| {
        let out = std::process::Command::new("git")
            .current_dir(cwd)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    };
    git_ok(&repo, &["init", "-b", "main"]);
    fs::write(repo.join("a.txt"), "line1\nline2\n").unwrap();
    git_ok(&repo, &["add", "."]);
    git_ok(
        &repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=t@t",
            "commit",
            "-m",
            "init",
        ],
    );
    let base_sha = git_ok(&repo, &["rev-parse", "HEAD"]);
    git_ok(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "w-test",
            wt.to_str().unwrap(),
            "HEAD",
        ],
    );
    fs::write(wt.join("a.txt"), "line1\nline2-edited\n").unwrap();
    fs::write(wt.join("new.txt"), "hello\n").unwrap();

    // Before applying to parent: NOT yet in target.
    assert!(
        !crate::git::worktree_changes_already_in_target(
            repo.to_str().unwrap(),
            wt.to_str().unwrap(),
            &base_sha
        )
        .await
        .unwrap()
    );

    // Simulate manual apply / squash merge into parent repo.
    fs::write(repo.join("a.txt"), "line1\nline2-edited\n").unwrap();
    fs::write(repo.join("new.txt"), "hello\n").unwrap();
    git_ok(&repo, &["add", "."]);
    git_ok(
        &repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=t@t",
            "commit",
            "-m",
            "squash",
        ],
    );

    assert!(
        crate::git::worktree_changes_already_in_target(
            repo.to_str().unwrap(),
            wt.to_str().unwrap(),
            &base_sha
        )
        .await
        .unwrap()
    );
}

#[tokio::test]
async fn worktree_changes_already_in_target_protects_uncommitted_edits_and_subdirectories() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let wt = tmp.path().join("wt");
    fs::create_dir_all(repo.join("sub")).unwrap();
    let git_ok = |cwd: &Path, args: &[&str]| {
        let out = std::process::Command::new("git")
            .current_dir(cwd)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    };
    git_ok(&repo, &["init", "-b", "main"]);
    fs::write(repo.join("root.txt"), "v1\n").unwrap();
    fs::write(repo.join("sub/nested.txt"), "nested\n").unwrap();
    git_ok(&repo, &["add", "."]);
    git_ok(
        &repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=t@t",
            "commit",
            "-m",
            "init",
        ],
    );
    let base_sha = git_ok(&repo, &["rev-parse", "HEAD"]);
    git_ok(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "w-uncommitted",
            wt.to_str().unwrap(),
            "HEAD",
        ],
    );

    // 1. Worker and parent have the EXACT same HEAD^{tree}, yet worker edited a tracked file
    //    without committing and with zero untracked files: MUST NOT be marked merged!
    fs::write(wt.join("root.txt"), "v2-uncommitted\n").unwrap();
    assert!(
        !crate::git::worktree_changes_already_in_target(
            repo.to_str().unwrap(),
            wt.to_str().unwrap(),
            &base_sha
        )
        .await
        .unwrap()
    );

    // 2. Even when parent's cwd is a subdirectory (`repo/sub`), unapplied edits to `root.txt`
    //    outside that subdirectory MUST NOT be skipped by `git apply --check`.
    assert!(
        !crate::git::worktree_changes_already_in_target(
            repo.join("sub").to_str().unwrap(),
            wt.to_str().unwrap(),
            &base_sha
        )
        .await
        .unwrap()
    );

    // 3. Once applied to repo root, checking from `repo/sub` succeeds.
    fs::write(repo.join("root.txt"), "v2-uncommitted\n").unwrap();
    assert!(
        crate::git::worktree_changes_already_in_target(
            repo.join("sub").to_str().unwrap(),
            wt.to_str().unwrap(),
            &base_sha
        )
        .await
        .unwrap()
    );

    // 4. Executable mode mismatch on an untracked file must NOT be treated as identical.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::write(wt.join("script.sh"), "#!/bin/sh\necho hi\n").unwrap();
        fs::write(repo.join("script.sh"), "#!/bin/sh\necho hi\n").unwrap();
        fs::set_permissions(wt.join("script.sh"), fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(repo.join("script.sh"), fs::Permissions::from_mode(0o644)).unwrap();
        assert!(
            !crate::git::worktree_changes_already_in_target(
                repo.to_str().unwrap(),
                wt.to_str().unwrap(),
                &base_sha
            )
            .await
            .unwrap()
        );
        fs::set_permissions(repo.join("script.sh"), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(
            crate::git::worktree_changes_already_in_target(
                repo.to_str().unwrap(),
                wt.to_str().unwrap(),
                &base_sha
            )
            .await
            .unwrap()
        );
    }
}

#[test]
fn provider_default_model_auto_route_note_and_global_orchestration_toggle() {
    let cfg = json!({
        "orchestration":{"roles":[
            {"id":"r1","name":"reviewer","provider":"codex","instructions":"do not include in hints"},
            {"id":"r2","name":"offline","provider":"backup-codex"}
        ]},
        "providers": {
            "claude": {
                "enabled": true,
                "command": ["/bin/sh"],
                "env": {"ANTHROPIC_API_KEY": "k1"},
                "defaultModel": "claude-opus-4-6",
                "defaultThinking": "high",
                "orchestrationNote": "Primary architect",
                "models": [
                    {"id": "claude-sonnet-4-6", "label": "Sonnet 4.6", "isDefault": true, "thinkingOptions": [{"id": "low", "label": "Low"}, {"id": "high", "label": "High"}]},
                    {"id": "claude-opus-4-6", "label": "Opus 4.6", "isDefault": false, "thinkingOptions": [{"id": "medium", "label": "Medium"}, {"id": "high", "label": "High"}]}
                ]
            },
            "codex": {
                "enabled": true,
                "command": ["/bin/sh"],
                "env": {"OPENAI_API_KEY": "k2"},
                "orchestrationNote": "Strict code reviewer",
                "models": [{"id": "gpt-5.4", "label": "GPT-5.4", "isDefault": true}]
            },
            "backup-codex": {
                "extends": "codex",
                "enabled": true,
                "command": ["/bin/sh"],
                "env": {"OPENAI_API_KEY": "k3"},
                "allowAutoRoute": false,
                "orchestrationNote": "Backup account only",
                "models": [{"id": "gpt-5.4", "label": "GPT-5.4", "isDefault": true}]
            },
            "antigravity": { "enabled": false },
            "grok": { "enabled": false },
            "unsigned-grok": {
                "extends": "grok",
                "enabled": true,
                "command": ["/bin/sh"],
                "env": {"GROK_HOME": "/nonexistent-aries-unsigned-grok"}
            }
        }
    });

    // 1. Snapshot applies user's defaultModel + defaultThinking onto models[*].isDefault.
    let snap = crate::provider::snapshot(&cfg);
    let claude = snap["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["provider"] == "claude")
        .unwrap();
    assert_eq!(claude["defaultModel"], "claude-opus-4-6");
    assert_eq!(claude["defaultThinking"], "high");
    assert_eq!(claude["allowAutoRoute"], true);
    assert_eq!(claude["orchestrationNote"], "Primary architect");
    let opus = claude["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == "claude-opus-4-6")
        .unwrap();
    assert_eq!(opus["isDefault"], true);
    assert_eq!(opus["defaultThinkingOptionId"], "high");

    // 2. ready_provider_ids filters out allowAutoRoute=false AND unsigned providers.
    let ready = ready_provider_ids(&cfg);
    assert!(ready.contains(&"claude".to_owned()));
    assert!(ready.contains(&"codex".to_owned()));
    assert!(!ready.contains(&"backup-codex".to_owned()));
    if std::env::var("XAI_API_KEY").is_err() {
        assert!(!ready.contains(&"unsigned-grok".to_owned()));
    }

    // 3. list_targets surfaces allowAutoRoute and orchestrationNote.
    let targets = list_targets(&cfg);
    let backup_target = targets["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["provider"] == "backup-codex")
        .unwrap();
    assert_eq!(backup_target["allowAutoRoute"], false);
    assert_eq!(backup_target["note"], "Backup account only");
    // Each model lists the reasoning levels `effort` takes for it, by id; none where it has none.
    let claude_target = targets["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["provider"] == "claude")
        .unwrap();
    let opus = claude_target["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == "claude-opus-4-6")
        .unwrap();
    assert_eq!(opus["efforts"], json!(["medium", "high"]));
    assert!(backup_target["models"][0].get("efforts").is_none());

    // 4. Meta-Router excludes allowAutoRoute=false, while direct resolve_target still works manually.
    let routed = resolve_route_with_quota(
        &cfg,
        Some("claude"),
        &RouteSpec {
            strategy: "different_family".into(),
            exclude_providers: vec!["codex".into(), "unsigned-grok".into()],
            ..Default::default()
        },
        |_| None,
    );
    assert!(
        routed.is_err(),
        "allowAutoRoute=false must not be auto-routed"
    );
    let manual = resolve_target(&cfg, "backup-codex").expect("manual explicit target still works");
    assert_eq!(manual.0, "backup-codex");

    // 5. system_prompt_hint includes role notes and turns off when orchestration.enabled == false.
    let dir = tempfile::tempdir().unwrap();
    let mut state = State::default();
    state
        .agents
        .insert("root".into(), json!({"id": "root", "provider": "claude"}));
    let hint = system_prompt_hint(dir.path(), &cfg, &state, "root").expect("hint when enabled");
    assert!(
        hint.contains("codex (Strict code reviewer) @reviewer"),
        "{hint}"
    );
    assert!(
        !hint.contains("@offline") && !hint.contains("do not include in hints"),
        "{hint}"
    );
    assert!(!hint.contains("backup-codex"), "{hint}");

    let mut off_cfg = cfg.clone();
    off_cfg["orchestration"] = json!({"enabled": false});
    assert!(system_prompt_hint(dir.path(), &off_cfg, &state, "root").is_none());
    crate::config::update(dir.path(), &json!({"orchestration": {"enabled": false}})).unwrap();
    assert!(!can_orchestrate_in(Some(dir.path()), &state, "root"));
    assert!(can_message_in(Some(dir.path()), &state, "root"));
    let plugin = ensure_claude_messages_plugin(dir.path()).unwrap();
    assert!(!plugin.join("skills").exists());
    let mcp = fs::read_to_string(plugin.join(".mcp.json")).unwrap();
    assert!(mcp.contains(MESSAGES_ONLY), "{mcp}");
}

#[test]
fn mcp_schema_declares_context_notify_and_route_preview() {
    let tools = mcp_tools(false);
    let delegate = tools.iter().find(|t| t["name"] == "orch_delegate").unwrap();
    let props = &delegate["inputSchema"]["properties"];
    assert_eq!(props["context"]["type"], "string");
    assert_eq!(props["notifyParent"]["type"], "boolean");
    assert!(tools.iter().any(|t| t["name"] == "orch_route"));
    assert!(serde_json::to_string(delegate).unwrap().len() < 850);
}

#[test]
fn mcp_call_request_forwards_context_notify_and_route_preview() {
    let req = mcp_tool_request(
        "orch_delegate",
        "tok",
        &json!({
            "to": "codex",
            "prompt": "Review",
            "role": "reviewer",
            "context": "clean",
            "notifyParent": false,
            "effort": "high",
            "group": "g1",
        }),
        false,
    )
    .unwrap()
    .1;
    assert_eq!(req["type"], "agent.worker.spawn.request");
    assert_eq!(req["token"], "tok");
    assert_eq!(req["context"], json!({"mode": "clean"}));
    assert_eq!(req["notifyParent"], false);
    assert_eq!(req["thinkingOptionId"], "high");
    assert_eq!(req["wakeGroupId"], "g1");

    let plain = mcp_tool_request("orch_delegate", "tok", &json!({"prompt": "x"}), false)
        .unwrap()
        .1;
    assert!(plain["context"].is_null());
    assert_eq!(plain["notifyParent"], true);
    assert!(plain["agentHost"].is_null());
    let there = json!({"prompt": "x", "agentHost": "Mini"});
    let there = mcp_tool_request("orch_delegate", "tok", &there, false)
        .unwrap()
        .1;
    assert_eq!(there["agentHost"], "Mini");
    assert!(there["route"].is_null());
    assert_eq!(plain["route"], json!({"strategy": "different_family"}));
    let empty_route = mcp_tool_request(
        "orch_delegate",
        "tok",
        &json!({"prompt": "x", "route": {}}),
        false,
    )
    .unwrap()
    .1;
    assert_eq!(
        empty_route["route"],
        json!({"strategy": "different_family"})
    );
    let quota_route = mcp_tool_request(
        "orch_delegate",
        "tok",
        &json!({"prompt": "x", "route": {"preferQuota": true}}),
        false,
    )
    .unwrap()
    .1;
    assert_eq!(
        quota_route["route"],
        json!({"strategy": "different_family", "preferQuota": true})
    );

    let file = mcp_tool_request(
        "orch_delegate",
        "tok",
        &json!({"prompt": "x", "path": "notes.md"}),
        false,
    )
    .unwrap()
    .1;
    assert_eq!(
        file["context"],
        json!({"mode": "attach", "attachments": [{"kind": "file", "path": "notes.md"}]})
    );
    let board = mcp_tool_request(
        "orch_delegate",
        "tok",
        &json!({"prompt": "x", "context": "brief", "path": "board:item-1"}),
        false,
    )
    .unwrap()
    .1;
    assert_eq!(
        board["context"],
        json!({"mode": "brief", "attachments": [{"kind": "board", "itemId": "item-1"}]})
    );
    let obj = json!({"mode": "diff", "includeDiff": true});
    let legacy = mcp_tool_request(
        "orch_delegate",
        "tok",
        &json!({"prompt": "x", "context": obj}),
        false,
    )
    .unwrap()
    .1;
    assert_eq!(legacy["context"], obj);
    assert_eq!(
        parse_spawn_context(&board["context"])
            .unwrap()
            .unwrap()
            .mode,
        "brief"
    );
    assert!(parse_spawn_context(&json!({"mode": "everything"})).is_err());

    let preview = mcp_tool_request(
        "orch_route",
        "tok",
        &json!({"to": "route:different_family", "route": {"preferQuota": true}}),
        false,
    )
    .unwrap()
    .1;
    assert_eq!(preview["type"], "agent.orchestration.route.request");
    assert_eq!(preview["token"], "tok");
    assert_eq!(preview["to"], "route:different_family");
    assert_eq!(preview["route"]["preferQuota"], true);

    let targets = mcp_tool_request("orch_targets", "tok", &json!({}), false)
        .unwrap()
        .1;
    assert_eq!(targets["type"], "agent.orchestration.targets.request");
    assert!(mcp_tool_request("orch_nope", "tok", &json!({}), false).is_err());
}

#[cfg(unix)]
#[test]
fn agent_requests_never_reach_manual_only_accounts() {
    let cfg = json!({
        "providers": {
            "claude": {
                "enabled": true,
                "command": ["/bin/sh"],
                "env": {"ANTHROPIC_API_KEY": "k1"},
                "models": [{"id": "claude-main", "label": "Claude Main", "isDefault": true}]
            },
            "codex": {
                "enabled": true,
                "command": ["/bin/sh"],
                "env": {"OPENAI_API_KEY": "k2"},
                "models": [{"id": "gpt-shared", "label": "GPT Shared", "isDefault": true}]
            },
            "backup-codex": {
                "extends": "codex",
                "enabled": true,
                "label": "Backup Codex",
                "command": ["/bin/sh"],
                "env": {"OPENAI_API_KEY": "k3"},
                "allowAutoRoute": false,
                "models": [{"id": "gpt-backup-only", "label": "GPT Backup Only", "isDefault": true}]
            },
            "antigravity": {"enabled": false},
            "grok": {"enabled": false}
        }
    });
    let resolve = |to: Option<&str>, route: Option<&Value>, agent: bool| {
        resolve_target_or_route_with_quota(&cfg, Some("claude"), to, route, agent, |_| None)
            .map(|r| r.0)
    };

    // An agent cannot name a manual-only account in any form.
    for to in [
        "backup-codex",
        "Backup Codex",
        "backup-codex:gpt-backup-only",
        "gpt-backup-only",
    ] {
        let err = resolve(Some(to), None, true).expect_err(to);
        assert!(err.contains("@backup-codex"), "{to}: {err}");
        // The same names keep working for a user's own manual request.
        assert_eq!(
            resolve(Some(to), None, false).unwrap(),
            "backup-codex",
            "{to}"
        );
    }

    // Fallbacks skip manual-only accounts for everyone; an auto-routable one is used.
    let fb = json!({"fallback": ["backup-codex", "codex"]});
    for agent in [true, false] {
        assert_eq!(
            resolve(Some("off-missing"), Some(&fb), agent).unwrap(),
            "codex"
        );
    }
    let only_manual = json!({"fallback": ["backup-codex"]});
    assert!(resolve(Some("off-missing"), Some(&only_manual), true).is_err());
    let routed_fb = json!({
        "strategy": "different_family",
        "excludeProviders": ["codex"],
        "fallback": ["backup-codex"]
    });
    assert!(resolve(None, Some(&routed_fb), true).is_err());
    assert!(resolve(None, Some(&routed_fb), false).is_err());

    // Routes never pick it; auto-routable explicit targets still work for agents.
    let routed = json!({"strategy": "different_family"});
    assert_eq!(resolve(None, Some(&routed), true).unwrap(), "codex");
    assert_eq!(resolve(Some("gpt-shared"), None, true).unwrap(), "codex");
}

#[test]
fn mcp_call_request_forwards_delivery_mode_and_read_offset() {
    let sent = mcp_tool_request(
        "orch_send",
        "tok-1",
        &json!({
            "workerId": "w-1",
            "prompt": "follow up",
            "mode": "steer",
            "operationId": "op-123"
        }),
        false,
    )
    .unwrap()
    .1;
    assert_eq!(sent["type"], "agent.worker.send.request");
    assert_eq!(sent["workerId"], "w-1");
    assert_eq!(sent["text"], "follow up");
    assert_eq!(sent["deliveryMode"], "steer");
    assert_eq!(sent["operationId"], "op-123");

    let read = mcp_tool_request(
        "orch_read",
        "tok-1",
        &json!({
            "workerId": "w-1",
            "offset": 4096,
            "maxChars": 2048,
            "operationId": "op-123"
        }),
        false,
    )
    .unwrap()
    .1;
    assert_eq!(read["type"], "agent.worker.read.request");
    assert_eq!(read["offset"], 4096);
    assert_eq!(read["maxChars"], 2048);
    assert_eq!(read["operationId"], "op-123");
}

#[test]
fn mcp_format_tool_answer_compacts_status_and_piggybacks_mid_turn_inbox() {
    let status_answer = json!({
        "parentAgentId": "p1",
        "workers": [{"id": "w1", "giant": "payload"}],
        "summary": [{"workerId": "w1", "phase": "running", "next": "End your turn"}],
        "pendingInbox": [{
            "kind": "worker",
            "workerId": "w2",
            "label": "reviewer",
            "status": "completed",
            "preview": "LGTM with 1 minor nit"
        }]
    });
    let rendered = mcp::format_mcp_tool_answer(OrchMcpTool::Status, &status_answer);
    assert!(!rendered.contains("giant"), "{rendered}");
    assert!(rendered.contains("reviewer"), "{rendered}");
    assert!(rendered.contains("[Aries Inbox ·"), "{rendered}");
    assert!(rendered.contains("LGTM with 1 minor nit"), "{rendered}");
}

#[test]
fn worker_status_projection_exposes_waiting_human_failure_and_next_guidance() {
    let mut state = State::default();
    let op_id = operation::create_operation(
        &mut state,
        Some("op-w1".into()),
        operation::OperationKind::Delegate,
        "parent-1",
        "worker-1",
        Some("m1"),
        operation::DeliveryKind::Dispatched,
        None,
        true,
        None,
    );
    state.worker_queues.insert(
        "worker-1".into(),
        vec![json!({"operationId": "op-q1", "text": "next"})],
    );

    let waiting_worker = json!({
        "id": "worker-1",
        "provider": "codex",
        "model": "gpt-5.4",
        "status": "running",
        "pendingPermissions": [{"id": "perm-1", "name": "shell"}],
        "lineage": {"label": "backend", "role": "worker", "isolation": "worktree", "notifyParent": true},
        "execution": {"phase": "running"}
    });
    let proj = operation::worker_status_projection(
        &state,
        Some("parent-1"),
        &waiting_worker,
        Some(json!({"toolCallCount": 3})),
        Some(12),
    );
    assert_eq!(proj["phase"], "waiting_human");
    assert_eq!(proj["operationId"], op_id);
    assert_eq!(proj["queuedFollowups"], 1);
    assert_eq!(proj["waitingOnHuman"]["count"], 1);
    assert_eq!(proj["waitingOnHuman"]["tools"], json!(["shell"]));
    assert_eq!(proj["activity"]["silentSecs"], 12);
    assert!(proj["next"].as_str().unwrap().contains("user approval"));

    let fail = operation::FailureInfo {
        reason: operation::FailureReason::UsageLimit,
        retryable: true,
        detail: "Quota exceeded".into(),
        reset_at: Some("2026-12-26T12:00:00Z".into()),
    };
    operation::finish_operation(
        &mut state,
        "op-w1",
        operation::OperationPhase::Failed,
        Some(&fail),
        "",
        0,
        false,
        None,
        None,
        None,
    );
    let failed_worker = json!({
        "id": "worker-1",
        "provider": "codex",
        "model": "gpt-5.4",
        "status": "error",
        "pendingPermissions": [],
        "lineage": {"label": "backend", "role": "worker", "isolation": "worktree", "notifyParent": true},
        "execution": {"phase": "failed"}
    });
    let fail_proj =
        operation::worker_status_projection(&state, Some("parent-1"), &failed_worker, None, None);
    assert_eq!(fail_proj["lastFailure"]["reason"], "usage_limit");
    assert_eq!(fail_proj["lastFailure"]["retryable"], true);
    assert_eq!(fail_proj["lastFailure"]["resetAt"], "2026-12-26T12:00:00Z");
    assert!(fail_proj["next"].as_str().unwrap().contains("usage limit"));
}

#[test]
fn mcp_schema_includes_wait_under_850_bytes_and_forwards_wait_request() {
    let tools = mcp_tools(false);
    let wait = tools.iter().find(|t| t["name"] == "orch_wait").unwrap();
    let serialized = serde_json::to_string(wait).unwrap();
    assert!(
        serialized.len() < 850,
        "orch_wait schema exceeded 850 bytes: {} bytes",
        serialized.len()
    );

    let req = mcp_tool_request(
        "orch_wait",
        "tok-wait",
        &json!({
            "workerId": "w-1",
            "workerIds": ["w-1", "w-2"],
            "group": "grp-a",
            "timeoutSecs": 45,
            "all": false
        }),
        false,
    )
    .unwrap()
    .1;
    assert_eq!(req["type"], "agent.worker.wait.request");
    assert_eq!(req["token"], "tok-wait");
    assert_eq!(req["workerId"], "w-1");
    assert_eq!(req["workerIds"], json!(["w-1", "w-2"]));
    assert_eq!(req["wakeGroupId"], "grp-a");
    assert_eq!(req["timeoutSecs"], 45);
    assert_eq!(req["all"], false);
}

#[test]
fn active_workers_compaction_summary_lists_running_waiting_and_unread_children() {
    let mut state = State::default();
    state
        .agents
        .insert("parent".into(), json!({"id": "parent", "status": "idle"}));
    state.agents.insert(
        "w-run".into(),
        json!({
            "id": "w-run",
            "parentAgentId": "parent",
            "provider": "codex",
            "status": "running",
            "createdAt": "2026-12-26T00:00:01Z",
            "lineage": {"parentAgentId": "parent", "label": "impl", "visibility": "supervised"},
            "execution": {"phase": "running"}
        }),
    );
    state.agents.insert(
        "w-human".into(),
        json!({
            "id": "w-human",
            "parentAgentId": "parent",
            "provider": "gemini",
            "status": "running",
            "createdAt": "2026-12-26T00:00:02Z",
            "pendingPermissions": [{"id": "p1", "name": "Bash"}],
            "lineage": {"parentAgentId": "parent", "label": "deploy", "visibility": "supervised"}
        }),
    );
    state.agents.insert(
        "w-unread".into(),
        json!({
            "id": "w-unread",
            "parentAgentId": "parent",
            "provider": "claude",
            "status": "idle",
            "createdAt": "2026-12-26T00:00:03Z",
            "lineage": {"parentAgentId": "parent", "label": "review", "visibility": "supervised"}
        }),
    );
    state.agents.insert(
        "w-done".into(),
        json!({
            "id": "w-done",
            "parentAgentId": "parent",
            "provider": "codex",
            "status": "idle",
            "createdAt": "2026-12-26T00:00:04Z",
            "lineage": {"parentAgentId": "parent", "label": "old", "visibility": "supervised"}
        }),
    );
    state.inbox.insert(
        "parent".into(),
        vec![json!({"kind": "worker", "workerId": "w-unread", "status": "completed"})],
    );

    let summary =
        active_workers_compaction_summary(&state, "parent").expect("expected compaction summary");
    assert!(summary.starts_with("<active_subagents>"));
    assert!(summary.ends_with("</active_subagents>"));
    assert!(summary.contains("workerId=w-run"));
    assert!(summary.contains("workerId=w-human"));
    assert!(summary.contains("waitingOnHuman=true"));
    assert!(summary.contains("tools=Bash"));
    assert!(summary.contains("workerId=w-unread"));
    assert!(summary.contains("phase=unread_completed"));
    assert!(!summary.contains("workerId=w-done"));
}

#[test]
fn queue_error_brake_cancels_queued_followups_after_failure_or_user_cancel() {
    let dir = tempfile::tempdir().unwrap();
    crate::config::update(
        dir.path(),
        &json!({"providers": {"codex": {"enabled": false}}}),
    )
    .unwrap();
    let mut host = Host::new(dir.path().to_path_buf(), State::default()).unwrap();
    host.state.agents.insert(
        "w-fail".into(),
        json!({
            "id": "w-fail",
            "provider": "codex",
            "cwd": dir.path().display().to_string(),
            "status": "error",
            "archivedAt": Value::Null,
            "lineage": {"parentAgentId": "parent", "visibility": "supervised"},
            "execution": {"version": 1, "phase": "failed"}
        }),
    );
    let op_fail = operation::create_operation(
        &mut host.state,
        Some("op-q-fail".into()),
        operation::OperationKind::Followup,
        "parent",
        "w-fail",
        None,
        operation::DeliveryKind::Queued,
        Some(operation::DeliveryMode::Queue),
        true,
        None,
    );
    host.state.worker_queues.insert(
        "w-fail".into(),
        vec![json!({"operationId": op_fail, "text": "follow up"})],
    );

    host.state.agents.insert(
        "w-cancel".into(),
        json!({
            "id": "w-cancel",
            "provider": "codex",
            "cwd": dir.path().display().to_string(),
            "status": "idle",
            "archivedAt": Value::Null,
            "lineage": {"parentAgentId": "parent", "visibility": "supervised"},
            "execution": {"version": 1, "phase": "canceled"}
        }),
    );
    let op_cancel = operation::create_operation(
        &mut host.state,
        Some("op-q-cancel".into()),
        operation::OperationKind::Followup,
        "parent",
        "w-cancel",
        None,
        operation::DeliveryKind::Queued,
        Some(operation::DeliveryMode::Queue),
        true,
        None,
    );
    host.state.worker_queues.insert(
        "w-cancel".into(),
        vec![json!({"operationId": op_cancel, "text": "queued after cancel"})],
    );

    host.state.agents.insert(
        "w-interrupt".into(),
        json!({
            "id": "w-interrupt",
            "provider": "codex",
            "cwd": dir.path().display().to_string(),
            "status": "idle",
            "archivedAt": Value::Null,
            "lineage": {"parentAgentId": "parent", "visibility": "supervised"},
            "execution": {"version": 1, "phase": "canceled"}
        }),
    );
    let op_interrupt = operation::create_operation(
        &mut host.state,
        Some("op-q-interrupt".into()),
        operation::OperationKind::Followup,
        "parent",
        "w-interrupt",
        None,
        operation::DeliveryKind::Queued,
        Some(operation::DeliveryMode::Interrupt),
        true,
        None,
    );
    host.state.worker_queues.insert(
        "w-interrupt".into(),
        vec![json!({"operationId": op_interrupt, "text": "replacement turn"})],
    );

    let shared: Shared = std::rc::Rc::new(std::cell::RefCell::new(host));
    delivery_finish::drain_worker_queue(&shared, "w-fail");
    delivery_finish::drain_worker_queue(&shared, "w-cancel");
    delivery_finish::drain_worker_queue(&shared, "w-interrupt");

    let host = shared.borrow();
    assert!(!host.state.worker_queues.contains_key("w-fail"));
    assert_eq!(host.state.operations["op-q-fail"]["phase"], "canceled");
    assert!(!host.state.worker_queues.contains_key("w-cancel"));
    assert_eq!(host.state.operations["op-q-cancel"]["phase"], "canceled");
    assert!(!host.state.worker_queues.contains_key("w-interrupt"));
    assert_eq!(host.state.operations["op-q-interrupt"]["phase"], "failed");
}

#[test]
fn inbox_wake_retry_cap_hands_off_deliverables_and_clears_retry() {
    let dir = tempfile::tempdir().unwrap();
    crate::config::update(
        dir.path(),
        &json!({"providers": {"codex": {"enabled": false}}}),
    )
    .unwrap();
    let mut state = State::default();
    state.agents.insert(
        "parent".into(),
        json!({
            "id": "parent",
            "provider": "codex",
            "cwd": dir.path().display().to_string(),
            "status": "idle",
            "archivedAt": Value::Null,
            "pendingPermissions": []
        }),
    );
    state.agents.insert(
        "w1".into(),
        json!({
            "id": "w1",
            "parentAgentId": "parent",
            "provider": "codex",
            "status": "idle",
            "archivedAt": Value::Null,
            "lineage": {
                "parentAgentId": "parent",
                "visibility": "supervised",
                "isolation": "worktree",
                "managedBy": "agent",
                "diffStat": {"files": ["a.rs"], "additions": 3, "deletions": 0}
            },
            "execution": {"version": 1, "phase": "completed", "owner": "agent"}
        }),
    );
    state.inbox.insert(
        "parent".into(),
        vec![json!({
            "kind": "worker",
            "workerId": "w1",
            "provider": "codex",
            "label": "w1",
            "status": "completed",
            "managedBy": "agent",
            "diffStat": {"files": ["a.rs"], "additions": 3, "deletions": 0},
            "reply": "done"
        })],
    );
    let host = Host::new(dir.path().to_path_buf(), state).unwrap();
    let shared: Shared = std::rc::Rc::new(std::cell::RefCell::new(host));
    for _ in 0..wake::MAX_INBOX_WAKE_RETRIES {
        maybe_flush_inbox(&shared, "parent");
    }

    let mut host = shared.borrow_mut();
    assert!(!host.orch.inbox_retry.contains_key("parent"));
    assert!(!host.state.inbox.contains_key("parent"));
    assert_eq!(host.state.agents["parent"]["requiresAttention"], true);
    assert_eq!(host.state.agents["parent"]["attentionReason"], "error");
    assert_eq!(host.state.agents["w1"]["lineage"]["managedBy"], "user");
    assert_eq!(host.state.agents["w1"]["execution"]["owner"], "user");
    let tl = host.timeline("parent").unwrap();
    assert!(tl.items().any(|item| {
        item["type"] == "notification"
            && item["message"]
                .as_str()
                .is_some_and(|m| m.contains("failed attempts"))
    }));
}
