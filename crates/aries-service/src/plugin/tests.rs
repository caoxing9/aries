use super::{AUTOMATION, INTEGRATION, PLUGIN, hidden, list, named, read, usage};
use serde_json::json;
use std::{fs, path::Path};

#[test]
fn an_optional_one_that_comes_with_aries_is_put_away_until_brought_in() {
    let kept = json!({});
    assert!(!hidden(&kept, false, "hub"));
    assert!(hidden(&kept, true, "more"));
    let kept = json!({"brought":["more"]});
    assert!(!hidden(&kept, true, "more"));
    // Removed again: put away as any other is.
    let kept = json!({"away":["more","hub"]});
    assert!(hidden(&kept, true, "more"));
    assert!(hidden(&kept, false, "hub"));
}

#[tokio::test]
async fn usage_is_read_from_those_that_are_there_and_on() {
    let home = tempfile::tempdir().unwrap();
    let entry = r#"{"providerId":"other","displayName":"Other","windows":[{"id":"weekly","label":"Weekly","usedPct":40}]}"#;
    let more = home.path().join("plugins/more");
    put(
        &more,
        INTEGRATION,
        r#"{"id":"more","usage":"cat read.json"}"#,
    );
    put(
        &more,
        "read.json",
        &format!(r#"{{"providers":[{entry},{{"windows":[]}}]}}"#),
    );
    // One that fails, and one that says something else, add nothing.
    put(
        &home.path().join("plugins/broken"),
        INTEGRATION,
        r#"{"id":"broken","usage":"exit 1"}"#,
    );
    put(
        &home.path().join("plugins/odd"),
        INTEGRATION,
        r#"{"id":"odd","usage":"echo hello"}"#,
    );
    let read = usage(home.path()).await;
    assert_eq!(read.len(), 1);
    assert_eq!(read[0]["providerId"], "other");
    assert_eq!(read[0]["windows"][0]["usedPct"], 40);
    // Turned off, it is not asked.
    fs::write(home.path().join("plugins.json"), r#"{"off":["more"]}"#).unwrap();
    assert!(usage(home.path()).await.is_empty());
}

/// `words` as the file `inside` of `dir`, the folders on the way made.
fn put(dir: &Path, inside: &str, words: &str) {
    let file = dir.join(inside);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, words).unwrap();
}

#[test]
fn an_integration_and_a_plugin_are_told_apart_by_their_manifests() {
    let home = tempfile::tempdir().unwrap();
    // An integration: a sign-in, something to use, and what it watches for.
    let hub = home.path().join("plugins/hub");
    put(
        &hub,
        INTEGRATION,
        r##"{"id":"hub","name":"Hub","setup":"./login","status":"./whoami","use":"./do",
            "interface":{"brandColor":"#24292f","logo":"./logo.png"},
            "params":[{"name":"token","secret":true}],
            "triggers":[{"id":"asked","label":"Someone asks","probe":"./probe","everyMs":60000,
                "params":[{"name":"repos","type":"multi","optionsFrom":"./repos"}]}]}"##,
    );
    let integration = read(&hub, "hub").unwrap();
    assert_eq!(integration["kind"], "integration");
    assert_eq!(integration["triggers"][0]["probe"], "./probe");
    assert_eq!(integration["triggers"][0]["everyMs"], 60000);
    assert_eq!(integration["triggers"][0]["params"][0]["name"], "repos");
    assert_eq!(integration["params"][0]["name"], "token");
    assert!(integration["automations"].is_null());
    // How it is shown: its colour, and its picture once that is there
    // (a client is sent it whole, and never where it is).
    assert_eq!(integration["color"], "#24292f");
    assert!(integration["logo"].is_null());
    put(&hub, "logo.png", "not much of a picture");
    let integration = read(&hub, "hub").unwrap();
    assert!(integration["logo"].as_str().unwrap().ends_with("logo.png"));
    let shown = super::shown(home.path(), integration.clone());
    assert!(
        shown["icon"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,")
    );
    assert!(shown.get("logo").is_none());
    // A plugin: what to do, started by an integration's trigger. Each
    // automation is a folder of its `automations`, as each skill is one
    // of its `skills`: the manifest lists neither.
    let watch = home.path().join("plugins/watch");
    put(
        &watch,
        PLUGIN,
        r#"{"id":"watch","name":"Watch","requires":["chat"]}"#,
    );
    put(
        &watch,
        "automations/review/prompt.md",
        "Review {{url}}. {{approve}}\n",
    );
    put(
        &watch,
        &format!("automations/review/{AUTOMATION}"),
        r#"{"trigger":"hub/asked","reply":"./reply","concurrency":2,
            "params":[{"name":"approve","type":"switch","prompt":{"yes":"Approve it.","no":"Only comment."}}]}"#,
    );
    // A folder there without one is no automation.
    fs::create_dir_all(watch.join("automations/notes")).unwrap();
    let plugin = read(&watch, "watch").unwrap();
    assert_eq!(plugin["kind"], "plugin");
    assert_eq!(plugin["automations"].as_array().unwrap().len(), 1);
    let automation = &plugin["automations"][0];
    assert_eq!(automation["id"], "review", "its folder's name");
    assert_eq!(automation["prompt"], "Review {{url}}. {{approve}}");
    assert_eq!(
        automation["name"], "Watch",
        "its plugin's name, without one of its own"
    );
    assert_eq!(automation["trigger"]["integration"], "hub");
    assert_eq!(automation["trigger"]["id"], "asked");
    assert_eq!(automation["reply"], "./reply");
    assert_eq!(automation["params"][0]["prompt"]["yes"], "Approve it.");
    // It counts on what it names, and on whose trigger starts it.
    assert_eq!(plugin["requires"], serde_json::json!(["chat", "hub"]));
    assert_eq!(plugin["skills"], serde_json::json!([]));
    assert_eq!(plugin["mcp"], serde_json::json!([]));
    assert!(super::claude_plugin(home.path(), &plugin).is_none());
    // A skill is a folder of its `skills` with a SKILL.md: there, it is brought.
    let skill = watch.join("skills/pair-up");
    put(
        &skill,
        "SKILL.md",
        "---\nname: pair-up\ndescription: \"Pairs an account with a person. Use when nobody is known.\"\n---\n\nFind them.\n",
    );
    put(&skill, "scripts/find", "#!/bin/sh\n");
    fs::create_dir_all(watch.join("skills/not-one")).unwrap();
    let plugin = read(&watch, "watch").unwrap();
    assert_eq!(plugin["skills"].as_array().unwrap().len(), 1);
    assert_eq!(plugin["skills"][0]["id"], "pair-up");
    assert_eq!(
        plugin["skills"][0]["description"],
        "Pairs an account with a person. Use when nobody is known."
    );
    // For an agent of Claude Code's they are a plugin of its own kind,
    // made in what this plugin keeps and never in its own folder.
    let made = super::claude_plugin(home.path(), &plugin).unwrap();
    assert_eq!(made, home.path().join("plugin-data/watch/claude-plugin"));
    let manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(made.join(".claude-plugin/plugin.json")).unwrap())
            .unwrap();
    assert_eq!(manifest["name"], "watch");
    assert!(made.join("skills/pair-up/SKILL.md").is_file());
    assert!(made.join("skills/pair-up/scripts/find").is_file());
    assert!(!made.join(".mcp.json").exists());
    assert!(!watch.join(".claude-plugin").exists());
    // What was taken out of the plugin is gone from the next agent's.
    fs::remove_dir_all(skill.join("scripts")).unwrap();
    super::claude_plugin(home.path(), &read(&watch, "watch").unwrap()).unwrap();
    assert!(!made.join("skills/pair-up/scripts").exists());
    assert!(super::claude_plugin(home.path(), &integration).is_none());
    assert!(plugin["triggers"].is_null());
    // The MCP servers it names in `.mcp.json` go the same way, what
    // they run found in the plugin's own folder.
    put(
        &watch,
        ".mcp.json",
        r#"{"mcpServers":{"tracker":{"command":"${CLAUDE_PLUGIN_ROOT}/serve","args":[]}}}"#,
    );
    let plugin = read(&watch, "watch").unwrap();
    assert_eq!(plugin["mcp"], serde_json::json!(["tracker"]));
    super::claude_plugin(home.path(), &plugin).unwrap();
    let servers: serde_json::Value =
        serde_json::from_slice(&fs::read(made.join(".mcp.json")).unwrap()).unwrap();
    assert_eq!(
        servers["mcpServers"]["tracker"]["command"],
        format!("{}/serve", watch.display())
    );
    // One that is Claude Code's plugin already is handed over as it is.
    put(&watch, ".claude-plugin/plugin.json", r#"{"name":"watch"}"#);
    assert_eq!(
        super::claude_plugin(home.path(), &plugin).unwrap(),
        watch.as_path()
    );
    // One that cannot be read is listed with why.
    let broken = home.path().join("plugins/broken");
    put(&broken, PLUGIN, "{");
    let all = list(home.path());
    assert_eq!(all.len(), 3);
    assert!(
        all.iter()
            .any(|plugin| plugin["id"] == "broken" && plugin["error"].is_string())
    );
    assert!(
        all.iter()
            .any(|plugin| plugin["id"] == "watch" && plugin["error"].is_null())
    );
}

#[test]
fn a_plugin_written_as_they_were_before_says_what_to_change() {
    let home = tempfile::tempdir().unwrap();
    let old = home.path().join("plugins/old");
    // Before the two were told apart.
    put(
        &old,
        PLUGIN,
        r#"{"id":"old","setup":"./login","automation":{"prompt":"Do it","probe":"./probe"}}"#,
    );
    let error = read(&old, "old").unwrap_err();
    assert!(error.contains(INTEGRATION), "{error}");
    // Before each automation had a folder.
    put(
        &old,
        PLUGIN,
        r#"{"id":"old","automations":[{"trigger":"hub/asked","prompt":"Do it"}]}"#,
    );
    let error = read(&old, "old").unwrap_err();
    assert!(error.contains(AUTOMATION), "{error}");
    // A trigger is named with its integration.
    put(&old, PLUGIN, r#"{"id":"old"}"#);
    put(
        &old,
        &format!("automations/do/{AUTOMATION}"),
        r#"{"trigger":"asked","prompt":"Do it"}"#,
    );
    let error = read(&old, "old").unwrap_err();
    assert!(error.contains("integration/trigger"), "{error}");
    assert!(error.contains("automations/do/"), "{error}");
    // And in the folder of the name before.
    let older = home.path().join("plugins/older");
    put(&older, ".sophon-plugin/plugin.json", r#"{"id":"older"}"#);
    let error = read(&older, "older").unwrap_err();
    assert!(
        error.contains(".sophon-plugin/plugin.json") && error.contains(PLUGIN),
        "{error}"
    );
}

#[test]
fn a_plugin_brings_integrations_unless_one_of_the_id_is_there_on_its_own() {
    let home = tempfile::tempdir().unwrap();
    let pack = home.path().join("plugins/pack");
    for brought in ["mail", "chat"] {
        put(
            &pack.join("integrations").join(brought),
            INTEGRATION,
            &format!(r#"{{"name":"{brought} of the pack","use":"./send"}}"#),
        );
    }
    put(&pack, PLUGIN, r#"{"id":"pack"}"#);
    put(
        &pack,
        &format!("automations/do/{AUTOMATION}"),
        r#"{"prompt":"Do it"}"#,
    );
    let own = home.path().join("plugins/chat");
    put(&own, INTEGRATION, r#"{"name":"Chat of my own"}"#);
    let all = list(home.path());
    let named_as = |id: &str| {
        all.iter()
            .find(|package| package["id"] == id)
            .unwrap_or_else(|| panic!("no {id}"))
    };
    assert_eq!(all.len(), 3);
    assert_eq!(named_as("mail")["source"], "plugin");
    assert_eq!(named_as("mail")["from"], "pack");
    assert_eq!(named_as("mail")["kind"], "integration");
    assert_eq!(named_as("chat")["name"], "Chat of my own");
    assert!(named_as("chat")["from"].is_null());
    // Off with its plugin.
    fs::write(home.path().join("plugins.json"), r#"{"off":["pack"]}"#).unwrap();
    let all = list(home.path());
    let mail = all.iter().find(|package| package["id"] == "mail").unwrap();
    assert_eq!(mail["enabled"], false);
}

/// The ones in this repository's `plugins`, as they are shipped.
#[test]
fn what_comes_with_aries_is_read_and_every_plugin_s_trigger_is_there() {
    let shipped = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins");
    let mut all = Vec::new();
    for entry in fs::read_dir(&shipped).unwrap().flatten() {
        if entry.path().is_dir() {
            let name = entry.file_name().to_str().unwrap().to_owned();
            all.push(read(&entry.path(), &name).unwrap_or_else(|error| panic!("{name}: {error}")));
        }
    }
    let integration = |id: &str| {
        all.iter()
            .find(|package| package["kind"] == "integration" && package["id"] == id)
    };
    assert!(integration("github").is_some() && integration("feishu").is_some());
    let plugins: Vec<_> = all
        .iter()
        .filter(|package| package["kind"] == "plugin")
        .collect();
    assert!(!plugins.is_empty());
    for plugin in plugins {
        for needed in plugin["requires"].as_array().unwrap() {
            assert!(integration(needed.as_str().unwrap()).is_some(), "{plugin}");
        }
        for automation in plugin["automations"].as_array().unwrap() {
            assert!(!automation["prompt"].as_str().unwrap().is_empty());
            let trigger = &automation["trigger"];
            let from = integration(trigger["integration"].as_str().unwrap()).unwrap();
            assert!(
                super::among_named(&from["triggers"], trigger["id"].as_str().unwrap()).is_some(),
                "{trigger}"
            );
            // Each choice a prompt names is one the automation asks for.
            for param in automation["params"].as_array().unwrap() {
                if param["prompt"].is_object() {
                    let name = format!(
                        "{{{{{}}}}}",
                        param["var"].as_str().or(param["name"].as_str()).unwrap()
                    );
                    assert!(
                        automation["prompt"].as_str().unwrap().contains(&name),
                        "{name}"
                    );
                }
            }
        }
    }
}

#[test]
fn param_guide_and_check_command_are_sanitized_for_clients() {
    let parsed = super::params(
        &json!([
            {
                "name": "ocr",
                "type": "switch",
                "label": "Enable OCR",
                "value": false,
                "check": "echo ok",
                "install": "npm i -g @alibaba-group/open-code-review",
                "remove": "npm uninstall -g @alibaba-group/open-code-review",
                "guide": {
                    "installLabel": "Install ocr",
                    "removeLabel": "Remove ocr",
                    "commands": [
                        {"label": "Install", "command": "npm i -g @alibaba-group/open-code-review", "when": "missing"},
                        {"label": "Empty", "command": "   "}
                    ],
                    "docsUrl": "https://github.com/alibaba/open-code-review",
                    "docsLabel": "Docs"
                }
            },
            {
                "name": "bad_url",
                "type": "switch",
                "guide": {
                    "docsUrl": "javascript:alert(1)"
                }
            }
        ]),
        "test.json",
    )
    .unwrap();
    assert_eq!(parsed[0]["check"], "echo ok");
    assert_eq!(
        parsed[0]["install"],
        "npm i -g @alibaba-group/open-code-review"
    );
    assert_eq!(
        parsed[0]["remove"],
        "npm uninstall -g @alibaba-group/open-code-review"
    );
    assert_eq!(parsed[0]["guide"]["commands"].as_array().unwrap().len(), 1);
    assert_eq!(parsed[0]["guide"]["commands"][0]["when"], "missing");
    assert_eq!(parsed[0]["guide"]["installLabel"], "Install ocr");
    assert_eq!(parsed[0]["guide"]["removeLabel"], "Remove ocr");
    assert_eq!(
        parsed[0]["guide"]["docsUrl"],
        "https://github.com/alibaba/open-code-review"
    );
    assert!(parsed[1]["guide"].is_null());

    let mut for_client = parsed[0].clone();
    super::asked(&mut for_client);
    assert_eq!(for_client["checkable"], true);
    assert_eq!(for_client["installable"], true);
    assert_eq!(for_client["removable"], true);
    assert!(for_client.get("check").is_none());
    assert!(for_client.get("install").is_none());
    assert!(for_client.get("remove").is_none());

    // Plain params without check/install/remove/guide keep the compact wire shape.
    let mut plain = parsed[1].clone();
    super::asked(&mut plain);
    assert!(plain.get("checkable").is_none());
    assert!(plain.get("installable").is_none());
    assert!(plain.get("removable").is_none());
    assert!(plain.get("guide").is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn param_command_timeout_kills_descendant_process_group() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("child.pid");
    let cmd = format!(
        "sleep 30 >/dev/null 2>&1 & echo $! > {}; wait",
        pid_file.display()
    );
    let err = super::run_in_group(
        &cmd,
        &dir.path().display().to_string(),
        Vec::new(),
        std::time::Duration::from_millis(400),
        "Timed out",
    )
    .await
    .unwrap_err();
    assert_eq!(err, "Timed out");
    let child_pid = fs::read_to_string(&pid_file)
        .expect("child pid recorded before timeout")
        .trim()
        .to_owned();
    assert!(!child_pid.is_empty());
    async fn assert_dead(pid: &str, label: &str) {
        let mut alive = true;
        for _ in 0..40 {
            let status = std::process::Command::new("kill")
                .args(["-0", pid])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .unwrap();
            if !status.success() {
                alive = false;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert!(!alive, "{label} pid {pid} survived process-group cleanup");
    }
    assert_dead(&child_pid, "shell descendant").await;

    // Exercise the real ocr_pr.py --install wrapper with a fake long-running npm
    // and verify cancellation kills both npm and its grandchild in the same group.
    let plugin_dir =
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../plugins/github-pr-watch");
    let fake_bin = dir.path().join("bin");
    fs::create_dir_all(&fake_bin).unwrap();
    let npm_pid_file = dir.path().join("npm.pid");
    let grand_pid_file = dir.path().join("grand.pid");
    let fake_npm = fake_bin.join("npm");
    fs::write(
        &fake_npm,
        format!(
            "#!/bin/sh\nsleep 30 >/dev/null 2>&1 &\ngrand=$!\necho \"$grand\" > {}.tmp && mv {}.tmp {}\necho \"$$\" > {}.tmp && mv {}.tmp {}\nwait\n",
            grand_pid_file.display(),
            grand_pid_file.display(),
            grand_pid_file.display(),
            npm_pid_file.display(),
            npm_pid_file.display(),
            npm_pid_file.display(),
        ),
    )
    .unwrap();
    let mut perms = fs::metadata(&fake_npm).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&fake_npm, perms).unwrap();

    let envs = vec![
        (
            "PATH".to_owned(),
            format!(
                "{}:{}",
                fake_bin.display(),
                std::env::var("PATH").unwrap_or_default()
            ),
        ),
        ("OCR_PR_PATH_ONLY".to_owned(), "1".to_owned()),
        (
            "ARIES_PLUGIN_DATA".to_owned(),
            dir.path().display().to_string(),
        ),
    ];
    let plugin_dir_str = plugin_dir.display().to_string();

    // 1) Cancellation path: drop the in-flight future once fake npm + grandchild are live.
    let mut task = Box::pin(super::run_in_group(
        "python3 skills/pr-review-guide/scripts/ocr_pr.py --install",
        &plugin_dir_str,
        envs.clone(),
        std::time::Duration::from_secs(30),
        "Timed out",
    ));
    let ready = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            tokio::select! {
                biased;
                res = &mut task => panic!("ocr_pr.py --install exited early: {res:?}"),
                _ = tokio::time::sleep(std::time::Duration::from_millis(25)) => {
                    if npm_pid_file.is_file() && grand_pid_file.is_file() {
                        break;
                    }
                }
            }
        }
    })
    .await;
    assert!(ready.is_ok(), "fake npm did not start within 10s");
    let npm_pid = fs::read_to_string(&npm_pid_file).unwrap().trim().to_owned();
    let grand_pid = fs::read_to_string(&grand_pid_file)
        .unwrap()
        .trim()
        .to_owned();
    assert!(!npm_pid.is_empty() && !grand_pid.is_empty());

    drop(task);
    assert_dead(&npm_pid, "cancelled fake npm").await;
    assert_dead(&grand_pid, "cancelled fake npm grandchild").await;

    // 2) Deadline path: let run_in_group hit its timeout while fake npm + grandchild are live.
    fs::remove_file(&npm_pid_file).unwrap();
    fs::remove_file(&grand_pid_file).unwrap();
    let err = super::run_in_group(
        "python3 skills/pr-review-guide/scripts/ocr_pr.py --install",
        &plugin_dir_str,
        envs,
        std::time::Duration::from_millis(800),
        "Install timed out",
    )
    .await
    .unwrap_err();
    assert_eq!(err, "Install timed out");
    let npm_pid2 = fs::read_to_string(&npm_pid_file)
        .expect("fake npm wrote pid before deadline")
        .trim()
        .to_owned();
    let grand_pid2 = fs::read_to_string(&grand_pid_file)
        .expect("fake npm grandchild wrote pid before deadline")
        .trim()
        .to_owned();
    assert!(!npm_pid2.is_empty() && !grand_pid2.is_empty());
    assert_dead(&npm_pid2, "timed-out fake npm").await;
    assert_dead(&grand_pid2, "timed-out fake npm grandchild").await;
}

#[test]
fn an_id_is_a_folder_s_name_and_no_path() {
    for id in ["feishu-pr-watch", "a.b_c", "X1"] {
        assert!(named(id), "{id}");
    }
    for id in ["", "..", ".hidden", "a/b", "a b", "../x"] {
        assert!(!named(id), "{id}");
    }
}

#[tokio::test]
async fn todo_action_preview_requires_declared_preview_command_and_classifies_errors() {
    let home = tempfile::tempdir().unwrap();
    let plugin_dir = home.path().join("plugins").join("demo-todo-plugin");
    let meta = plugin_dir.join(".aries-plugin");
    fs::create_dir_all(&meta).unwrap();
    fs::write(
        meta.join("plugin.json"),
        serde_json::to_vec_pretty(&json!({
            "id": "demo-todo-plugin",
            "name": "Demo Todo Plugin",
            "version": "0.1.0",
            "todoActions": {
                "no-preview": {
                    "label": "No Preview",
                    "command": "echo '{\"ok\":true,\"ran\":\"command\"}'"
                },
                "uncertain-send": {
                    "label": "Uncertain Send",
                    "previewCommand": "echo '{\"ok\":true,\"channel\":\"demo\",\"destination\":\"u1\",\"text\":\"hi\"}'",
                    "command": "echo '{\"ok\":false,\"uncertain\":true,\"message\":\"timed out\"}'; exit 1"
                },
                "definite-fail": {
                    "label": "Definite Fail",
                    "previewCommand": "echo '{\"ok\":true,\"channel\":\"demo\",\"destination\":\"u1\",\"text\":\"hi\"}'",
                    "command": "echo '{\"ok\":false,\"message\":\"invalid recipient\"}'; exit 1"
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    // Client-facing summary strips internal `command` and `previewCommand`.
    let summary = super::shown(
        home.path(),
        super::find(home.path(), "demo-todo-plugin").unwrap(),
    );
    assert!(summary["todoActions"]["uncertain-send"]["command"].is_null());
    assert!(summary["todoActions"]["uncertain-send"]["previewCommand"].is_null());
    assert_eq!(summary["todoActions"]["uncertain-send"]["hasPreview"], true);
    assert_eq!(summary["todoActions"]["no-preview"]["hasPreview"], false);

    // Action lacking `previewCommand` is rejected before executing `command`.
    let err =
        super::run_todo_action_preview(home.path(), "demo-todo-plugin", "no-preview", &json!({}))
            .await
            .unwrap_err();
    assert!(err.contains("previewCommand"), "unexpected error: {err}");

    // Action with `previewCommand` executes read-only preview cleanly.
    let prev = super::run_todo_action_preview(
        home.path(),
        "demo-todo-plugin",
        "uncertain-send",
        &json!({}),
    )
    .await
    .unwrap();
    assert_eq!(prev["destination"], "u1");

    // Delivery errors are strictly classified into Uncertain vs Definite.
    let uncertain = super::run_todo_action(
        home.path(),
        "demo-todo-plugin",
        "uncertain-send",
        &json!({}),
    )
    .await
    .unwrap_err();
    assert!(matches!(uncertain, super::TodoActionError::Uncertain(_)));

    let definite =
        super::run_todo_action(home.path(), "demo-todo-plugin", "definite-fail", &json!({}))
            .await
            .unwrap_err();
    assert!(matches!(definite, super::TodoActionError::Definite(_)));
}

#[test]
fn find_matches_list_for_direct_and_plugin_nested_integrations() {
    let home = tempfile::tempdir().unwrap();
    let plug_a = home.path().join("plugins/plug-a");
    fs::create_dir_all(plug_a.join(".aries-plugin")).unwrap();
    fs::write(
        plug_a.join(".aries-plugin/plugin.json"),
        json!({"id": "plug-a", "name": "Plug A"}).to_string(),
    )
    .unwrap();
    let nested = plug_a.join("integrations/sub-int");
    fs::create_dir_all(nested.join(".aries-plugin")).unwrap();
    fs::write(
        nested.join(".aries-plugin/integration.json"),
        json!({"id": "sub-int", "name": "Sub Integration"}).to_string(),
    )
    .unwrap();

    let listed = super::list(home.path());
    for id in ["plug-a", "sub-int"] {
        let expected = listed.iter().find(|p| p["id"] == id).cloned();
        let actual = super::find(home.path(), id);
        assert_eq!(actual, expected, "find({id}) must match list()");
    }
    assert!(super::find(home.path(), "does-not-exist").is_none());

    // Standalone installed integration overrides the plugin-nested one of the same id.
    let standalone = home.path().join("plugins/sub-int");
    fs::create_dir_all(standalone.join(".aries-plugin")).unwrap();
    fs::write(
        standalone.join(".aries-plugin/integration.json"),
        json!({"id": "sub-int", "name": "Standalone Sub"}).to_string(),
    )
    .unwrap();
    let found = super::find(home.path(), "sub-int").unwrap();
    assert_eq!(found["name"], "Standalone Sub");
    assert_eq!(found["source"], "file");
    assert!(found["from"].is_null());
}

#[cfg(unix)]
#[tokio::test]
async fn run_cmd_in_group_kills_grandchild_on_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("grandchild.pid");
    let script = format!("sleep 30 & echo $! > '{}'; wait", pid_file.display());
    let cmd = crate::platform::sh(&script);
    let res = super::run_cmd_in_group_outcome(
        cmd,
        dir.path().to_str().unwrap(),
        Vec::new(),
        None,
        std::time::Duration::from_millis(250),
        "Timed out",
    )
    .await;
    assert!(matches!(res, Err(super::RunGroupError::Timeout(_))));
    if let Ok(raw) = fs::read_to_string(&pid_file)
        && let Ok(gpid) = raw.trim().parse::<i32>()
        && gpid > 0
    {
        // Give the kernel a brief moment to reap the killed grandchild.
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        unsafe extern "C" {
            fn kill(pid: std::ffi::c_int, sig: std::ffi::c_int) -> std::ffi::c_int;
        }
        let alive = unsafe { kill(gpid, 0) } == 0;
        assert!(
            !alive,
            "grandchild pid {gpid} should have been killed with process group"
        );
    }
}
