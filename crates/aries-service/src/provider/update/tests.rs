use super::*;
use std::io::Write;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

#[cfg(unix)]
fn write_executable(path: &Path, script: &str) {
    use std::os::unix::fs::PermissionsExt;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, script).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

async fn spawn_http_once(
    status_line: &'static str,
    body: String,
) -> (String, tokio::task::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 4096];
        let n = socket.read(&mut buf).await.unwrap_or(0);
        let req = String::from_utf8_lossy(&buf[..n]).into_owned();
        let response = format!(
            "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = socket.write_all(response.as_bytes()).await;
        let _ = socket.shutdown().await;
        req
    });
    (format!("http://{addr}"), handle)
}

#[test]
fn recognizes_native_agy_native_claude_brew_and_npm_installs() {
    assert_eq!(
        install_of("/Users/me/.local/bin/agy"),
        Some(Install::AgyNative)
    );
    assert_eq!(
        install_of("/Users/me/.local/share/antigravity/bin/agy"),
        Some(Install::AgyNative)
    );
    assert_eq!(
        install_of("/opt/homebrew/Caskroom/antigravity-cli/1.5.21/agy"),
        Some(Install::BrewCask {
            name: "antigravity-cli".into()
        })
    );
    assert_eq!(install_of("/opt/homebrew/Caskroom/--force/1.0/agy"), None);
    assert_eq!(
        install_of("/Users/me/.local/share/claude/versions/2.1.321"),
        Some(Install::ClaudeNative)
    );
    assert_eq!(
        install_of("/opt/homebrew/Cellar/codex/0.1.0/bin/codex"),
        Some(Install::BrewFormula {
            name: "codex".into()
        })
    );
    assert_eq!(
        install_of("/opt/homebrew/Cellar/-bad/0.1.0/bin/codex"),
        None
    );
    assert_eq!(
        install_of("/usr/local/lib/node_modules/@openai/codex/bin/codex"),
        Some(Install::Npm {
            name: "@openai/codex".into()
        })
    );
}

#[test]
fn recognizes_windows_installs_and_npm_cmd_shims() {
    assert_eq!(
        install_of(r"C:\Users\me\.local\bin\claude.exe"),
        Some(Install::ClaudeNative)
    );
    assert_eq!(
        install_of(r"C:\Users\me\AppData\Local\agy\bin\agy.exe"),
        Some(Install::AgyNative)
    );
    assert_eq!(
        install_of(r"C:\Users\me\AppData\Roaming\npm\node_modules\@openai\codex\bin\codex.js"),
        Some(Install::Npm {
            name: "@openai/codex".into()
        })
    );
    let dir = tempfile::tempdir().unwrap();
    let shim = dir.path().join("gemini.cmd");
    let content = [
        "@ECHO off",
        "SET dp0=%~dp0",
        r#""%_prog%"  "%dp0%\node_modules\@google\gemini-cli\dist\index.js" %*"#,
    ]
    .join("\r\n");
    fs::write(&shim, content).unwrap();
    assert_eq!(
        resolve_install(&shim),
        Some(Install::Npm {
            name: "@google/gemini-cli".into()
        })
    );
}

#[test]
fn recognizes_homebrew_cask_wrapper_scripts_and_ignores_comments_or_options() {
    let dir = tempfile::tempdir().unwrap();
    let wrapper = dir.path().join("agy");
    fs::write(
        &wrapper,
        [
            "#!/bin/sh",
            "# Migrated from /opt/homebrew/Caskroom/old-cask/1.0/agy",
            "export AGY_CLI_DISABLE_AUTO_UPDATE=\"true\"",
            "exec '/opt/homebrew/Caskroom/antigravity-cli/1.5.25,4542227695927296/antigravity' \"$@\"",
        ]
        .join("\n"),
    )
    .unwrap();
    assert_eq!(
        resolve_install(&wrapper),
        Some(Install::BrewCask {
            name: "antigravity-cli".into()
        })
    );

    let comment_only = dir.path().join("comment-only");
    fs::write(
        &comment_only,
        [
            "#!/bin/sh",
            "# /opt/homebrew/Caskroom/antigravity-cli/1.5.25/antigravity",
            "exec /usr/local/bin/other \"$@\"",
        ]
        .join("\n"),
    )
    .unwrap();
    assert_eq!(resolve_install(&comment_only), None);

    let option_token = dir.path().join("option-token");
    fs::write(
        &option_token,
        [
            "#!/bin/sh",
            "exec '/opt/homebrew/Caskroom/--force/1.0/antigravity' \"$@\"",
        ]
        .join("\n"),
    )
    .unwrap();
    assert_eq!(resolve_install(&option_token), None);

    let plain = dir.path().join("not-a-script");
    fs::write(
        &plain,
        "exec '/opt/homebrew/Caskroom/antigravity-cli/1.5.25/antigravity'",
    )
    .unwrap();
    assert_eq!(resolve_install(&plain), None);

    assert_eq!(
        cask_from_wrapper("#!/bin/sh\nexec -- \"/opt/homebrew/Caskroom/codex/1.0/codex\" \"$@\""),
        Some("codex".into())
    );
    assert_eq!(
        cask_from_wrapper("#!/bin/sh\nexec /opt/homebrew/Caskroom/agy-cli/2.0/agy \"$@\""),
        Some("agy-cli".into())
    );
    assert_eq!(
        cask_from_wrapper(
            "#!/bin/bash\nA='x y' AGY_CLI_DISABLE_AUTO_UPDATE=\"true\" exec \"/opt/homebrew/Caskroom/antigravity-cli/1.6.6,52/antigravity\"  \"$@\""
        ),
        Some("antigravity-cli".into())
    );
    assert_eq!(
        cask_version(Path::new(
            "/opt/homebrew/Caskroom/antigravity-cli/1.6.6,52/antigravity"
        )),
        Some("1.6.6".into())
    );
    assert_eq!(cask_version(Path::new("/usr/local/bin/agy")), None);
}

#[test]
fn produces_manual_update_command_line() {
    assert_eq!(command_line(&Install::AgyNative), "agy update");
    assert_eq!(command_line(&Install::ClaudeNative), "claude update");
    assert_eq!(
        command_line(&Install::BrewCask {
            name: "antigravity-cli".into()
        }),
        "brew upgrade --cask antigravity-cli"
    );
    assert_eq!(
        command_line(&Install::BrewFormula {
            name: "codex".into()
        }),
        "brew upgrade codex"
    );
    assert_eq!(
        command_line(&Install::Npm {
            name: "@openai/codex".into()
        }),
        "npm install -g @openai/codex@latest"
    );
}

#[test]
fn extracts_semantic_versions_including_homebrew_cask_build_strings() {
    assert_eq!(version_of("agy 1.5.21").as_deref(), Some("1.5.21"));
    assert_eq!(
        version_of("1.5.25,4542227695927296").as_deref(),
        Some("1.5.25")
    );
    assert_eq!(
        version_of("2.1.321 (Claude Code)").as_deref(),
        Some("2.1.321")
    );
    assert_eq!(version_of("invalid"), None);
}

#[test]
fn maps_platforms_to_antigravity_manifest_targets() {
    assert_eq!(
        antigravity_manifest_target("darwin", "arm64", false).as_deref(),
        Some("darwin_arm64")
    );
    assert_eq!(
        antigravity_manifest_target("macos", "aarch64", false).as_deref(),
        Some("darwin_arm64")
    );
    assert_eq!(
        antigravity_manifest_target("darwin", "x64", false).as_deref(),
        Some("darwin_amd64")
    );
    assert_eq!(
        antigravity_manifest_target("linux", "x64", false).as_deref(),
        Some("linux_amd64")
    );
    assert_eq!(
        antigravity_manifest_target("linux", "arm64", true).as_deref(),
        Some("linux_arm64_musl")
    );
    assert_eq!(
        antigravity_manifest_target("win32", "x64", false).as_deref(),
        Some("windows_amd64")
    );
    assert_eq!(
        antigravity_manifest_target("windows", "x86_64", false).as_deref(),
        Some("windows_amd64")
    );
    assert_eq!(antigravity_manifest_target("freebsd", "x64", false), None);
    assert_eq!(antigravity_manifest_target("darwin", "ia32", false), None);
}

#[tokio::test]
async fn fetches_latest_native_agy_version_from_manifest() {
    let target = current_antigravity_manifest_target().unwrap();
    let body = json!({
        "version": "1.5.27",
        "url": "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.27-123/darwin-arm/cli_mac_arm64.tar.gz"
    })
    .to_string();
    let (base, req_task) = spawn_http_once("200 OK", body).await;

    let version = latest_with(&Install::AgyNative, &base, &base, None, false)
        .await
        .unwrap();
    assert_eq!(version, "1.5.27");
    let req = req_task.await.unwrap();
    assert!(
        req.starts_with(&format!("GET /{target}.json HTTP/")),
        "unexpected request: {req}"
    );
}

#[tokio::test]
async fn rejects_antigravity_manifest_error_or_missing_version() {
    let (base_err, req_err) = spawn_http_once("503 Service Unavailable", "down".into()).await;
    let err = latest_with(&Install::AgyNative, &base_err, &base_err, None, false)
        .await
        .unwrap_err();
    assert_eq!(err, "antigravity manifest: 503");
    let _ = req_err.await;

    let (base_bad, req_bad) =
        spawn_http_once("200 OK", json!({ "version": "invalid" }).to_string()).await;
    let err = latest_with(&Install::AgyNative, &base_bad, &base_bad, None, false)
        .await
        .unwrap_err();
    assert_eq!(err, "no version in Antigravity manifest");
    let _ = req_bad.await;
}

#[tokio::test]
async fn fetches_latest_npm_and_validates_package_name() {
    let (base, req_task) =
        spawn_http_once("200 OK", json!({ "version": "0.9.4" }).to_string()).await;
    let version = latest_with(
        &Install::Npm {
            name: "@openai/codex".into(),
        },
        &base,
        &base,
        None,
        false,
    )
    .await
    .unwrap();
    assert_eq!(version, "0.9.4");
    let req = req_task.await.unwrap();
    assert!(
        req.starts_with("GET /@openai/codex/latest HTTP/"),
        "unexpected request: {req}"
    );

    let bad = latest_with(
        &Install::Npm {
            name: "../evil".into(),
        },
        &base,
        &base,
        None,
        false,
    )
    .await
    .unwrap_err();
    assert_eq!(bad, "not an npm package");
}

#[cfg(unix)]
#[tokio::test]
async fn parses_homebrew_cask_and_formula_versions_when_checking_latest() {
    let dir = tempfile::tempdir().unwrap();
    let args_log = dir.path().join("brew.args");
    let brew = dir.path().join("brew");
    write_executable(
        &brew,
        &format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\nif [ \"$3\" = \"--cask\" ]; then\n  printf '%s' '{{\"casks\":[{{\"version\":\"1.5.25,4542227695927296\"}}]}}'\nelse\n  printf '%s' '{{\"formulae\":[{{\"versions\":{{\"stable\":\"0.4.2\"}}}}]}}'\nfi\n",
            args_log.display()
        ),
    );

    let cask_version = latest_with(
        &Install::BrewCask {
            name: "antigravity-cli".into(),
        },
        ANTIGRAVITY_MANIFEST_BASE,
        NPM_REGISTRY_BASE,
        Some(&brew),
        false,
    )
    .await
    .unwrap();
    assert_eq!(cask_version, "1.5.25");
    let logged = fs::read_to_string(&args_log).unwrap();
    assert_eq!(
        logged.lines().collect::<Vec<_>>(),
        ["info", "--json=v2", "--cask", "antigravity-cli"]
    );

    let formula_version = latest_with(
        &Install::BrewFormula {
            name: "codex".into(),
        },
        ANTIGRAVITY_MANIFEST_BASE,
        NPM_REGISTRY_BASE,
        Some(&brew),
        false,
    )
    .await
    .unwrap();
    assert_eq!(formula_version, "0.4.2");
}

#[cfg(unix)]
#[tokio::test]
async fn strips_agy_disable_auto_update_variants_for_native_agy_update_without_mutating_env() {
    let dir = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(dir.path()).unwrap();
    let agy = root.join(".local/bin/agy");
    let dump = root.join("child.dump");
    write_executable(
        &agy,
        &format!(
            "#!/bin/sh\nprintf 'ARGS:%s\\n' \"$*\" > '{}'\nenv >> '{}'\n",
            dump.display(),
            dump.display()
        ),
    );

    let extra_env = vec![
        (
            OsString::from("AGY_CLI_DISABLE_AUTO_UPDATE"),
            OsString::from("true"),
        ),
        (
            OsString::from("Agy_Cli_Disable_Auto_Update"),
            OsString::from("1"),
        ),
    ];
    let res = update_agent_with(
        &agy.to_string_lossy(),
        OsString::from("/usr/bin:/bin"),
        Some(root.clone()),
        None,
        &extra_env,
    )
    .await;
    assert_eq!(res, json!({ "ok": true }));
    let recorded = fs::read_to_string(&dump).unwrap();
    assert!(recorded.lines().next() == Some("ARGS:update"), "{recorded}");
    for line in recorded.lines().skip(1) {
        let key = line.split('=').next().unwrap_or_default();
        assert!(
            !key.eq_ignore_ascii_case("AGY_CLI_DISABLE_AUTO_UPDATE"),
            "env var leaked: {line}"
        );
    }
    assert!(recorded.contains("HOMEBREW_NO_AUTO_UPDATE=1"));
    assert!(recorded.contains("HOMEBREW_NO_INSTALL_CLEANUP=1"));
}

#[cfg(unix)]
#[tokio::test]
async fn updates_npm_cli_with_adjacent_npm_missing_from_path_and_prepends_path() {
    let dir = tempfile::tempdir().unwrap();
    let home = fs::canonicalize(dir.path()).unwrap();
    let prefix = home.join(".nvm/versions/node/v22.1.0");
    let pkg = prefix.join("lib/node_modules/@deepseek-ai/dsh/lib");
    fs::create_dir_all(&pkg).unwrap();
    fs::create_dir_all(prefix.join("bin")).unwrap();
    fs::write(pkg.join("bin.js"), "").unwrap();

    let dump = home.join("npm.dump");
    write_executable(
        &prefix.join("bin/npm"),
        &format!(
            "#!/bin/sh\nprintf 'PATH=%s\\n' \"$PATH\" > '{}'\nprintf '%s\\n' \"$@\" >> '{}'\n",
            dump.display(),
            dump.display()
        ),
    );
    std::os::unix::fs::symlink(pkg.join("bin.js"), prefix.join("bin/dsh")).unwrap();

    let res = update_agent_with(
        &prefix.join("bin/dsh").to_string_lossy(),
        OsString::from("/usr/bin"),
        Some(home.clone()),
        None,
        &[],
    )
    .await;
    assert_eq!(res, json!({ "ok": true }));

    let recorded = fs::read_to_string(&dump).unwrap();
    let mut lines = recorded.lines();
    assert_eq!(
        lines.next(),
        Some(format!("PATH={}:/usr/bin", prefix.join("bin").display()).as_str())
    );
    let args: Vec<&str> = lines.collect();
    assert_eq!(
        args,
        [
            "install",
            "-g",
            "--prefix",
            &prefix.to_string_lossy(),
            "@deepseek-ai/dsh@latest",
        ]
    );
}

#[cfg(unix)]
#[test]
fn finds_npm_for_copy_whose_own_folder_has_none() {
    let dir = tempfile::tempdir().unwrap();
    let home = fs::canonicalize(dir.path()).unwrap();
    let node = home.join(".volta/bin");
    let npm = node.join("npm");
    write_executable(&npm, "#!/bin/sh\n");
    let real = home.join(".local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js");
    let nothing = home.join("nothing");
    assert_eq!(
        npm_for(
            &home.join(".local/bin/dsh"),
            &real,
            nothing.as_os_str(),
            Some(&home),
        ),
        (Some(npm), Some(home.join(".local")))
    );
}

#[cfg(unix)]
#[tokio::test]
async fn update_agent_reports_validation_and_last_output_line_on_failure() {
    assert_eq!(
        update_agent("relative/path").await,
        json!({ "ok": false, "error": "no such program" })
    );
    let dir = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(dir.path()).unwrap();
    let unknown = root.join("custom-tool");
    let mut file = fs::File::create(&unknown).unwrap();
    writeln!(file, "not a known install").unwrap();
    assert_eq!(
        update_agent(&unknown.to_string_lossy()).await,
        json!({ "ok": false, "error": "Aries does not know how it was installed" })
    );

    let failing_agy = root.join(".local/bin/agy");
    write_executable(
        &failing_agy,
        "#!/bin/sh\necho 'starting update'\necho 'network unreachable' >&2\necho '' >&2\nexit 1\n",
    );
    assert_eq!(
        update_agent_with(
            &failing_agy.to_string_lossy(),
            OsString::from("/usr/bin:/bin"),
            Some(root),
            None,
            &[],
        )
        .await,
        json!({ "ok": false, "error": "network unreachable" })
    );
}

#[tokio::test]
async fn inspect_returns_nulls_for_non_absolute_path() {
    assert_eq!(
        inspect("not-absolute").await,
        json!({ "install": null, "command": null, "latest": null })
    );
}

#[test]
fn install_of_classifies_generated_tokens_and_rejects_bad_brew_tokens() {
    let alphabet = b"abc0123._+-";
    let mut state: u32 = 4700;
    let mut next = || -> u32 {
        state = state.wrapping_add(0x6d2b_79f5);
        let mut t = (state ^ (state >> 15)).wrapping_mul(1 | state);
        t = (t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t))) ^ t;
        t ^ (t >> 14)
    };
    for _ in 0..100 {
        let len = (next() as usize % 10) + 1;
        let mut suffix = String::with_capacity(len);
        for _ in 0..len {
            let idx = next() as usize % alphabet.len();
            suffix.push(alphabet[idx] as char);
        }
        let tok = format!("tool-{suffix}");
        assert_eq!(
            install_of(&format!("/opt/homebrew/Caskroom/{tok}/1.0/bin/x")),
            Some(Install::BrewCask { name: tok.clone() })
        );
        assert_eq!(
            install_of(&format!("/opt/homebrew/Cellar/{tok}/1.0/bin/x")),
            Some(Install::BrewFormula { name: tok.clone() })
        );
        assert_eq!(
            install_of(&format!("/usr/local/lib/node_modules/@scope/{tok}/bin.js")),
            Some(Install::Npm {
                name: format!("@scope/{tok}")
            })
        );
        assert_eq!(
            install_of(&format!("/opt/homebrew/Caskroom/{tok};rm/1.0/bin/x")),
            None
        );
    }
    assert_eq!(
        install_of("/Users/me/.local/share/claude/versions/2.0.0"),
        Some(Install::ClaudeNative)
    );
    assert_eq!(
        install_of("/Users/me/.local/bin/agy"),
        Some(Install::AgyNative)
    );
}
