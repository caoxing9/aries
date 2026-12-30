use super::*;

#[test]
fn titles_are_tidied() {
    assert_eq!(
        tidy_title("  \n**“修复 macOS 拖放”。**\n后面的解释"),
        Some("修复 macOS 拖放".into())
    );
    assert_eq!(
        tidy_title("Title: Fix   drag and drop."),
        Some("Fix drag and drop".into())
    );
    assert_eq!(
        tidy_title("# 标题：Codex 归档同步"),
        Some("Codex 归档同步".into())
    );
    assert_eq!(tidy_title("{\"error\":1}"), None);
    assert_eq!(tidy_title("  \n "), None);
    assert_eq!(tidy_title(&"长".repeat(100)).unwrap().chars().count(), 80);
}

/// Names a thread with the Codex on this host, its account and models:
/// `cargo test -p aries-service names_a_thread -- --ignored --nocapture`.
#[tokio::test]
#[ignore = "starts Codex and asks its model"]
async fn names_a_thread() {
    let settings = json!({});
    let luna: Vec<Option<String>> = crate::models::list("codex", &settings)
        .iter()
        .filter_map(|model| model["id"].as_str())
        .find(|id| id.contains("luna"))
        .map(|id| Some(id.to_owned()))
        .into_iter()
        .collect();
    println!("models: {luna:?}");
    let started = std::time::Instant::now();
    let title = tokio::task::LocalSet::new().run_until(name(
        &settings,
        &[],
        "00000000-0000-0000-0000-000000000000",
        &luna,
        "iOS 上找不到以前的会话，因为会话标题全是第一句话，帮我看看 Aries 怎么给 Codex 会话自动起名",
    ))
    .await;
    println!("{:?} in {:?}", title, started.elapsed());
}

#[cfg(unix)]
#[test]
fn another_account_takes_the_usual_rules_and_skills_and_keeps_its_own() {
    use std::fs;
    let (usual, account) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let (usual, account) = (usual.path(), account.path());
    fs::write(usual.join("AGENTS.md"), "rules").unwrap();
    for skill in ["tidy", "mine", "gone", ".system"] {
        fs::create_dir_all(usual.join("skills").join(skill)).unwrap();
    }
    // The account's own: a skill of the same name, and Codex's system ones.
    fs::create_dir_all(account.join("skills/mine")).unwrap();
    fs::create_dir_all(account.join("skills/.system")).unwrap();
    link_usual(account, usual);
    let link = |name: &str| fs::read_link(account.join(name)).ok();
    assert_eq!(link("AGENTS.md"), Some(usual.join("AGENTS.md")));
    assert_eq!(link("skills/tidy"), Some(usual.join("skills/tidy")));
    assert_eq!(link("skills/gone"), Some(usual.join("skills/gone")));
    assert_eq!((link("skills/mine"), link("skills/.system")), (None, None));
    assert!(account.join("skills/mine").is_dir());

    // A skill taken out of the usual folder goes from the account too.
    fs::remove_dir(usual.join("skills/gone")).unwrap();
    link_usual(account, usual);
    assert!(account.join("skills/gone").symlink_metadata().is_err());
    assert_eq!(link("skills/tidy"), Some(usual.join("skills/tidy")));

    // The usual folder is not linked to itself.
    link_usual(usual, usual);
    assert!(fs::read_link(usual.join("skills/tidy")).is_err());
}

#[test]
fn an_account_reads_as_the_agents_settings_read_a_sign_in() {
    let chatgpt = json!({"account":{"type":"chatgpt","email":"me@example.com","planType":"pro"}});
    assert_eq!(
        account_status(&chatgpt),
        json!({"loggedIn":true,"authMethod":"chatgpt","email":"me@example.com","planTier":"ChatGPT Pro 200"})
    );
    assert_eq!(
        account_status(&json!({"account":{"type":"apiKey"}})),
        json!({"loggedIn":true,"authMethod":"api_key"})
    );
    assert_eq!(
        account_status(&json!({"account":null,"requiresOpenaiAuth":true})),
        json!({"loggedIn":false})
    );
    // A plan it does not know is still ChatGPT's.
    assert_eq!(
        account_status(&json!({"account":{"type":"chatgpt","email":null,"planType":"new-plan"}}))["planTier"],
        "ChatGPT"
    );
}

#[test]
fn an_item_is_rows_by_what_it_did() {
    let ran = rows(
        &json!({"type":"commandExecution","id":"c","command":"ls","cwd":"/w",
        "status":"completed","aggregatedOutput":"a\n","exitCode":0}),
    );
    assert_eq!(ran[0]["status"], "completed");
    assert_eq!(
        ran[0]["detail"],
        json!({"type":"shell","command":"ls","cwd":"/w","output":"a\n","exitCode":0})
    );
    let patched = rows(
        &json!({"type":"fileChange","id":"p","status":"inProgress","changes":[
        {"path":"/w/a","kind":{"type":"add"},"diff":"hello\n"},
        {"path":"/w/b","kind":{"type":"update","move_path":null},"diff":"@@ -1 +1 @@\n-a\n+b\n"},
        {"path":"/w/c","kind":{"type":"delete"},"diff":"gone1\ngone2\n"}]}),
    );
    assert_eq!(patched.len(), 3);
    assert_eq!(
        (
            patched[0]["callId"].clone(),
            patched[0]["detail"]["type"].clone(),
            patched[0]["detail"]["addedLines"].clone(),
            patched[0]["detail"]["removedLines"].clone(),
        ),
        (json!("p:0"), json!("write"), json!(1), json!(0))
    );
    assert_eq!(patched[1]["detail"]["unifiedDiff"], "@@ -1 +1 @@\n-a\n+b\n");
    assert_eq!(
        (
            patched[1]["detail"]["addedLines"].clone(),
            patched[1]["detail"]["removedLines"].clone(),
        ),
        (json!(1), json!(1))
    );
    assert_eq!(
        (
            patched[2]["detail"]["type"].clone(),
            patched[2]["detail"]["addedLines"].clone(),
            patched[2]["detail"]["removedLines"].clone(),
            patched[2]["detail"]["unifiedDiff"].clone(),
        ),
        (
            json!("edit"),
            json!(0),
            json!(2),
            json!("@@ -1,2 +0,0 @@\n-gone1\n-gone2\n"),
        )
    );
    assert!(rows(&json!({"type":"userMessage","id":"u"})).is_empty());

    let collab = rows(&json!({
        "type": "collabAgentToolCall",
        "id": "col-1",
        "status": "completed",
        "prompt": "Audit parser edge cases",
        "receiverThreadIds": ["thr_1", "", "  ", "thr_2"]
    }));
    assert_eq!(collab.len(), 1);
    assert_eq!(
        collab[0]["detail"],
        json!({
            "type": "sub_agent",
            "description": "Audit parser edge cases",
            "log": "",
            "subagentIds": ["thr_1", "thr_2"]
        })
    );

    let collab_empty = rows(&json!({
        "type": "collabAgentToolCall",
        "id": "col-2",
        "status": "inProgress",
        "prompt": "Starting worker",
        "receiverThreadIds": ["", "   "]
    }));
    assert_eq!(collab_empty.len(), 1);
    assert!(collab_empty[0]["detail"].get("subagentIds").is_none());
}

#[test]
fn readonly_access_policy_uses_kernel_readonly_sandbox_without_approval_prompts() {
    let mut start = Start {
        family: "codex",
        cwd: "/repo".into(),
        settings: json!({}),
        session: None,
        model: Some("gpt-5.4".into()),
        thinking: None,
        mode: "read-only".into(),
        cost: 0.0,
        env: Vec::new(),
        plugins: Vec::new(),
        record: None,
        append_system_prompt: Some("Stay concise.".into()),
        additional_directories: Vec::new(),
        features: Value::Null,
        fork_from: Some("thr_parent".into()),
        fork_fallback_context: None,
        access_policy: super::super::AccessPolicy::ReadOnly,
        orchestration: super::super::OrchestrationPolicy::default(),
        computer: None,
        skydive: None,
    };
    let ro_params = thread_base_params(&start);
    assert_eq!(ro_params["sandbox"], "read-only");
    assert_eq!(ro_params["approvalPolicy"], "never");
    assert_eq!(ro_params["developerInstructions"], "Stay concise.");
    assert!(turn_sandbox_policy(&start).is_none());
    // Codex's speed is said only once chosen here; one the model is
    // not in the catalog for is said as chosen.
    assert_eq!(ro_params.get("serviceTier"), None);
    start.features = json!({"service_tier": "ultrafast"});
    assert_eq!(thread_base_params(&start)["serviceTier"], "ultrafast");
    start.features = json!({"service_tier": "default"});
    assert_eq!(thread_base_params(&start)["serviceTier"], "default");
    start.features = Value::Null;

    // Autonomous isolated worktree runs kernel workspace-write sandbox with zero prompts,
    // granting write access ONLY to `run_dir` + optional `git_dir` (never `workspace_dir`
    // or `board_shared_dir`).
    start.mode = "auto".into();
    start.additional_directories = vec!["/repo".into(), "/boards/root/shared".into()];
    start.access_policy = super::super::AccessPolicy::IsolatedDir {
        run_dir: "/wt/1".into(),
        workspace_dir: "/repo".into(),
        board_shared_dir: Some("/boards/root/shared".into()),
        git_dir: Some("/repo/.git/worktrees/1".into()),
        autonomous: true,
    };
    let wt_params = thread_base_params(&start);
    assert_eq!(wt_params["sandbox"], "workspace-write");
    assert_eq!(wt_params["approvalPolicy"], "never");
    let wt_sandbox = turn_sandbox_policy(&start).expect("turn sandbox policy");
    assert_eq!(wt_sandbox["type"], "workspaceWrite");
    assert_eq!(
        wt_sandbox["writableRoots"],
        json!(["/wt/1", "/repo/.git/worktrees/1"])
    );

    // Non-git IsolatedDir grants write access strictly to `run_dir` only.
    start.access_policy = super::super::AccessPolicy::IsolatedDir {
        run_dir: "/boards/root/runs/w1".into(),
        workspace_dir: "/notes".into(),
        board_shared_dir: Some("/boards/root/shared".into()),
        git_dir: None,
        autonomous: true,
    };
    let nongit_sandbox = turn_sandbox_policy(&start).expect("non-git sandbox policy");
    assert_eq!(
        nongit_sandbox["writableRoots"],
        json!(["/boards/root/runs/w1"])
    );

    // Ordinary interactive user selecting "read-only" mode still asks on request.
    start.mode = "read-only".into();
    start.additional_directories.clear();
    start.access_policy = super::super::AccessPolicy::Standard;
    let interactive_params = thread_base_params(&start);
    assert_eq!(interactive_params["sandbox"], "read-only");
    assert_eq!(interactive_params["approvalPolicy"], "on-request");
}

#[test]
fn server_args_injects_aries_orch_mcp_only_when_can_orchestrate() {
    let mut start = Start {
        family: "codex",
        cwd: "/repo".into(),
        settings: json!({}),
        session: None,
        model: None,
        thinking: None,
        mode: "auto".into(),
        cost: 0.0,
        env: vec![
            ("ARIES_AGENT_TOKEN".into(), "secret-tok".into()),
            ("ARIES_AGENT_ID".into(), "agent-1".into()),
            ("ARIES_SERVICE_HOME".into(), "/tmp/aries home".into()),
        ],
        plugins: Vec::new(),
        record: None,
        append_system_prompt: None,
        additional_directories: Vec::new(),
        features: Value::Null,
        fork_from: None,
        fork_fallback_context: None,
        access_policy: super::super::AccessPolicy::Standard,
        orchestration: super::super::OrchestrationPolicy {
            can_orchestrate: false,
            can_message: false,
            aries_home: Some(std::path::PathBuf::from("/tmp/aries home")),
            memory: false,
            todo: false,
            borrowed: false,
        },
        computer: None,
        skydive: None,
    };
    assert_eq!(server_args_for(&start).unwrap(), vec!["app-server"]);

    start.orchestration.can_orchestrate = true;
    let args = server_args_for(&start).unwrap();
    assert_eq!(args.last().map(String::as_str), Some("app-server"));
    assert!(
        args.iter()
            .any(|a| a == r#"mcp_servers.aries_orch.command="/tmp/aries home/bin/aries""#)
    );
    assert!(
        args.iter()
            .any(|a| a == r#"mcp_servers.aries_orch.args=["mcp-orch","--home","/tmp/aries home"]"#)
    );
    assert!(args.iter().any(|a| a == r#"mcp_servers.aries_orch.env_vars=["ARIES_AGENT_TOKEN","ARIES_AGENT_ID","ARIES_SERVICE_HOME"]"#));
    // Secret token must NEVER appear directly in CLI arguments.
    assert!(!args.iter().any(|a| a.contains("secret-tok")));
    assert!(!args.iter().any(|a| a.contains("cua-driver")));

    // Computer use on: the driver, its telemetry switched off by name.
    start.computer = Some(std::path::PathBuf::from("/opt/aries/cua-driver"));
    let args = server_args_for(&start).unwrap();
    assert_eq!(args.last().map(String::as_str), Some("app-server"));
    assert!(
        args.iter()
            .any(|a| a == r#"mcp_servers.cua-driver.command="/opt/aries/cua-driver""#)
    );
    let expected = format!(
        "mcp_servers.cua-driver.args={}",
        serde_json::to_string(&crate::computer::args()).unwrap()
    );
    assert!(args.contains(&expected));
    assert!(args.iter().any(|a| a == r#"mcp_servers.cua-driver.env_vars=["CUA_DRIVER_RS_TELEMETRY_ENABLED","CUA_TELEMETRY_ENABLED"]"#));
    assert!(!args.iter().any(|a| a.contains("openskydive")));

    // Web pages through OpenSkydive: its server too.
    start.skydive = Some(std::path::PathBuf::from("/opt/aries/openskydive"));
    let args = server_args_for(&start).unwrap();
    assert!(
        args.iter()
            .any(|a| a == r#"mcp_servers.openskydive.command="/opt/aries/openskydive""#)
    );
    assert!(
        args.iter()
            .any(|a| a == r#"mcp_servers.openskydive.args=["mcp"]"#)
    );
}

#[cfg(unix)]
#[tokio::test]
async fn bare_wire_version_omits_jsonrpc_and_null_notify_params() {
    use crate::provider::runtime::{
        process::Process,
        rpc::{JsonRpc, RpcClient, WireVersion},
    };
    use std::{path::PathBuf, process::Stdio, time::Duration};

    let script = concat!(
        "IFS= read -r call1 || exit 2\n",
        "printf '%s\\n' '{\"id\":88,\"method\":\"server/ping\",\"params\":{}}'\n",
        "IFS= read -r refused || exit 3\n",
        "printf '%s\\n' '{\"id\":1,\"result\":{\"ok\":true}}'\n",
        "IFS= read -r req2 || exit 4\n",
        "IFS= read -r note_null || exit 5\n",
        "IFS= read -r note_obj || exit 6\n",
        "IFS= read -r resp || exit 7\n",
        "printf '%s\\n' \"$call1\"\n",
        "printf '%s\\n' \"$refused\"\n",
        "printf '%s\\n' \"$req2\"\n",
        "printf '%s\\n' \"$note_null\"\n",
        "printf '%s\\n' \"$note_obj\"\n",
        "printf '%s\\n' \"$resp\"\n",
        "exit 0\n",
    );
    let mut command = tokio::process::Command::new("sh");
    command.args(["-c", script]).stderr(Stdio::piped());
    let process = Process::from_command("mock-codex", PathBuf::from("/bin/sh"), command).unwrap();

    let mut rpc: JsonRpc<&'static str> = JsonRpc::with_version(WireVersion::Bare);
    rpc.attach(process);

    let run = async {
        let ok = rpc
            .call_with("initialize", json!({"capabilities": null}), "Codex", |_| {})
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ok, json!({"ok": true}));

        let id2 = rpc
            .request("turn/start", json!({"a": 1}), "turn")
            .await
            .unwrap();
        assert_eq!(rpc.take_sent(id2), Some("turn"));
        rpc.notify("initialized", Value::Null).await.unwrap();
        rpc.notify("custom/note", json!({"x": 2})).await.unwrap();
        rpc.respond(&json!(5), json!({"decision": "accept"}))
            .await
            .unwrap();

        let call1: Value = serde_json::from_str(&rpc.next_line().await.unwrap()).unwrap();
        assert!(call1.get("jsonrpc").is_none());
        assert_eq!(call1["method"], "initialize");

        let refused: Value = serde_json::from_str(&rpc.next_line().await.unwrap()).unwrap();
        assert!(refused.get("jsonrpc").is_none());
        assert_eq!(refused["id"], 88);
        assert_eq!(refused["error"]["code"], -32601);

        let req2: Value = serde_json::from_str(&rpc.next_line().await.unwrap()).unwrap();
        assert!(req2.get("jsonrpc").is_none());
        assert_eq!(req2["id"], id2);

        let note_null: Value = serde_json::from_str(&rpc.next_line().await.unwrap()).unwrap();
        assert_eq!(note_null, json!({"method": "initialized"}));

        let note_obj: Value = serde_json::from_str(&rpc.next_line().await.unwrap()).unwrap();
        assert!(note_obj.get("jsonrpc").is_none());
        assert_eq!(
            note_obj,
            json!({"method": "custom/note", "params": {"x": 2}})
        );

        let resp: Value = serde_json::from_str(&rpc.next_line().await.unwrap()).unwrap();
        assert!(resp.get("jsonrpc").is_none());
        assert_eq!(resp, json!({"id": 5, "result": {"decision": "accept"}}));
    };
    tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("bare JsonRpc test timed out");

    let client_script = concat!(
        "IFS= read -r init_req || exit 2\n",
        "printf '%s\\n' '{\"id\":1,\"result\":{}}'\n",
        "IFS= read -r init_note || exit 3\n",
        "printf '%s\\n' \"$init_req\"\n",
        "printf '%s\\n' \"$init_note\"\n",
        "exit 0\n",
    );
    let mut client_cmd = tokio::process::Command::new("sh");
    client_cmd
        .args(["-c", client_script])
        .stderr(Stdio::piped());
    let client_proc =
        Process::from_command("mock-codex", PathBuf::from("/bin/sh"), client_cmd).unwrap();
    let mut client = RpcClient::with_version(client_proc, WireVersion::Bare, "Codex");

    let run_client = async {
        assert_eq!(
            client.call("initialize", json!({})).await.unwrap(),
            json!({})
        );
        client.notify("initialized", Value::Null).await.unwrap();
        let seen_req: Value = serde_json::from_str(&client.next_line().await.unwrap()).unwrap();
        assert!(seen_req.get("jsonrpc").is_none());
        assert_eq!(seen_req["method"], "initialize");
        let seen_note: Value = serde_json::from_str(&client.next_line().await.unwrap()).unwrap();
        assert_eq!(seen_note, json!({"method": "initialized"}));
    };
    tokio::time::timeout(Duration::from_secs(5), run_client)
        .await
        .expect("bare RpcClient test timed out");
}

#[test]
fn interruption_uses_the_turn_error_and_only_adds_a_relevant_denial() {
    let mut interruption = interruption::Interruption::default();
    interruption.warning(&json!("Earlier warning"));
    interruption.reviewed(&json!({"status":"denied","rationale":"No permission."}));
    let error = json!({"codexErrorInfo":"tooManyDenials","message":"Too many denials."});
    assert_eq!(
        interruption.message(&error).as_deref(),
        Some("Too many denials.\nNo permission.")
    );
    assert_eq!(
        interruption
            .message(&json!({"message":"No permission.","codexErrorInfo":"tooManyDenials"}))
            .as_deref(),
        Some("No permission.")
    );
    assert_eq!(
        interruption
            .message(&json!({"message":"Session budget reached."}))
            .as_deref(),
        Some("Session budget reached.")
    );
    interruption.reviewed(&json!({"status":"approved"}));
    assert_eq!(interruption.message(&Value::Null), None);
    assert_eq!(
        interruption.message(&error).as_deref(),
        Some("Too many denials.")
    );
}
