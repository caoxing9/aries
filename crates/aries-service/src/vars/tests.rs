use super::*;

fn run<F: std::future::Future>(future: F) -> F::Output {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    tokio::task::LocalSet::new().block_on(&runtime, future)
}

fn request(kind: &str, fields: Value) -> Value {
    let mut request = fields;
    request["type"] = json!(kind);
    request
}

#[test]
fn names_the_system_aries_or_a_sign_in_owns_are_refused() {
    for name in ["SIGNOZ_API_KEY", "posthog_key", "_X", "OPENAI_API_KEY"] {
        assert_eq!(refused(name), None, "{name}");
    }
    for name in [
        "",
        "1X",
        "A-B",
        "A B",
        "PATH",
        "HOME",
        "ARIES_AGENT_TOKEN",
        "DYLD_INSERT_LIBRARIES",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_BASE_URL",
        "CODEX_HOME",
        "CLAUDE_CODE_USE_BEDROCK",
    ] {
        assert!(refused(name).is_some(), "{name}");
    }
}

#[test]
fn a_secret_is_said_to_be_set_and_never_shown() {
    let home = tempfile::tempdir().unwrap();
    run(async {
        for (name, value, secret) in [
            ("PLAIN", "hello", false),
            ("TOKEN", "s3cr3t", true),
            ("SIGNOZ_API_KEY", "op://Teable/SigNoz/credential", true),
        ] {
            handle(
                home.path().to_owned(),
                &request(
                    "env/set",
                    json!({"name":name,"value":value,"secret":secret}),
                ),
            )
            .await
            .unwrap();
        }
        let listed = handle(home.path().to_owned(), &request("env/list", json!({})))
            .await
            .unwrap();
        let text = listed.to_string();
        assert!(!text.contains("s3cr3t"));
        let vars = &listed["message"]["payload"]["vars"];
        assert_eq!(vars[0]["value"], "hello");
        assert_eq!(vars[1]["value"], Value::Null);
        assert_eq!(vars[1]["set"], true);
        assert_eq!(vars[2]["source"], "1password");
        assert_eq!(vars[2]["value"], "op://Teable/SigNoz/credential");
        // Its name and kind change; the value stays as it was.
        handle(
            home.path().to_owned(),
            &request(
                "env/set",
                json!({"name":"API_TOKEN","previous":"TOKEN","secret":true}),
            ),
        )
        .await
        .unwrap();
        let (plain, references) = for_agents(home.path());
        assert_eq!(
            plain,
            vec![
                ("PLAIN".into(), "hello".into()),
                ("API_TOKEN".into(), "s3cr3t".into())
            ]
        );
        assert_eq!(
            references,
            vec![(
                "SIGNOZ_API_KEY".into(),
                "op://Teable/SigNoz/credential".into(),
                None
            )]
        );
        handle(
            home.path().to_owned(),
            &request("env/remove", json!({"name":"PLAIN"})),
        )
        .await
        .unwrap();
        assert_eq!(for_agents(home.path()).0.len(), 1);
        assert!(
            handle(
                home.path().to_owned(),
                &request("env/set", json!({"name":"PATH","value":"/x"}))
            )
            .await
            .is_err()
        );
    });
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(home.path().join(FILE))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o077, 0, "only its owner reads it");
    }
}

#[cfg(unix)]
#[test]
fn references_are_read_together_once_and_kept() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let count = dir.path().join("count");
    let program = dir.path().join("op");
    // A stand-in for op: `inject` swaps each reference for its last
    // path segment upper-cased; `read` does the same for one.
    let script = r#"#!/bin/sh
echo x >> 'COUNT'
for a; do last=$a; done
case "$*" in *missing*) echo '[ERROR] item not found' >&2; exit 1;; esac
case "$2" in
inject) perl -pe 's#\{\{ op://\S*/(\S+) \}\}#uc($1)#ge' "$last";;
read) printf '%s' "${last##*/}" | tr a-z A-Z;;
esac
"#;
    fs::write(
        &program,
        script.replace("COUNT", &count.display().to_string()),
    )
    .unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    let refs = vec![
        ("A".to_owned(), "op://v/item/alpha".to_owned()),
        ("B".to_owned(), "op://v/item/beta".to_owned()),
    ];
    run(async {
        let (values, failed) =
            resolve_with(&program, &refs, Some("acct"), false, Some(7 * DAY)).await;
        assert!(failed.is_empty(), "{failed:?}");
        assert_eq!(
            values,
            vec![("A".into(), "ALPHA".into()), ("B".into(), "BETA".into())]
        );
        // Kept: asked again, op is not.
        let calls = fs::read_to_string(&count).unwrap().lines().count();
        let (again, _) = resolve_with(&program, &refs, Some("acct"), false, Some(7 * DAY)).await;
        assert_eq!(again, values);
        assert_eq!(fs::read_to_string(&count).unwrap().lines().count(), calls);
        // One op cannot read is left out, with why.
        let bad = vec![("C".to_owned(), "op://v/item/missing".to_owned())];
        let (none, failed) = resolve_with(&program, &bad, Some("acct"), false, Some(7 * DAY)).await;
        assert!(none.is_empty());
        assert_eq!(failed[0].0, "C");
        assert!(failed[0].1.contains("item not found"), "{}", failed[0].1);
    });
}

#[cfg(unix)]
#[test]
fn a_reference_that_failed_is_not_asked_again_until_checked() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let count = dir.path().join("count");
    let program = dir.path().join("op");
    let script = format!(
        "#!/bin/sh\necho x >> '{}'\necho '[ERROR] 2026/12/09 10:00:00 item not found' >&2\nexit 1\n",
        count.display()
    );
    fs::write(&program, script).unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    let calls = || fs::read_to_string(&count).map_or(0, |text| text.lines().count());
    let bad = vec![("C".to_owned(), "op://v/gone/field".to_owned())];
    run(async {
        let (_, failed) = resolve_with(&program, &bad, Some("acct-f"), false, Some(7 * DAY)).await;
        assert_eq!(failed[0].1, "item not found");
        assert_eq!(calls(), 1);
        // A new conversation: told why again, 1Password not asked.
        let (_, failed) = resolve_with(&program, &bad, Some("acct-f"), false, Some(7 * DAY)).await;
        assert_eq!(failed[0].1, "item not found");
        assert_eq!(calls(), 1);
        assert_eq!(
            failed_lately(Some("acct-f"), "op://v/gone/field").as_deref(),
            Some("item not found")
        );
        // Checked from Settings: asked at once.
        resolve_with(&program, &bad, Some("acct-f"), true, Some(7 * DAY)).await;
        assert_eq!(calls(), 2);
        // Set again: forgotten.
        forget(Some("acct-f"), "op://v/gone/field");
        assert_eq!(failed_lately(Some("acct-f"), "op://v/gone/field"), None);
    });
}

#[cfg(unix)]
#[test]
fn a_refused_unlock_is_not_asked_once_per_reference() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let count = dir.path().join("count");
    let program = dir.path().join("op");
    let script = format!(
        "#!/bin/sh\necho \"$*\" >> '{}'\necho '[ERROR] authorization prompt dismissed, please try again' >&2\nexit 1\n",
        count.display()
    );
    fs::write(&program, script).unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    let refs = vec![
        ("A".to_owned(), "op://v/item/alpha".to_owned()),
        ("B".to_owned(), "op://v/item/beta".to_owned()),
        ("C".to_owned(), "op://v/item/gamma".to_owned()),
    ];
    run(async {
        let (values, failed) =
            resolve_with(&program, &refs, Some("acct-r"), false, Some(7 * DAY)).await;
        assert!(values.is_empty());
        assert_eq!(failed.len(), 3);
        assert!(
            failed.iter().all(|(_, why)| why.contains("dismissed")),
            "{failed:?}"
        );
        let asked = fs::read_to_string(&count).unwrap();
        assert_eq!(
            asked.lines().count(),
            1,
            "one prompt, no read per reference: {asked}"
        );
        assert!(asked.contains("inject"), "{asked}");
    });
}

/// A stand-in op that counts its calls and answers `inject` and `read`
/// with each reference's last segment upper-cased.
#[cfg(unix)]
fn counting_op(dir: &Path) -> (PathBuf, PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    let count = dir.join("count");
    let program = dir.join("op");
    let script = r#"#!/bin/sh
echo x >> 'COUNT'
for a; do last=$a; done
case "$2" in
inject) perl -pe 's#\{\{ op://\S*/(\S+) \}\}#uc($1)#ge' "$last";;
read) printf '%s' "${last##*/}" | tr a-z A-Z;;
esac
"#;
    fs::write(
        &program,
        script.replace("COUNT", &count.display().to_string()),
    )
    .unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    (program, count)
}

/// The service started again: memory gone, the Keychain kept.
fn restart() {
    CACHE.with(|cache| cache.borrow_mut().clear());
    FAILED.with(|failed| failed.borrow_mut().clear());
    LOADED.with(|loaded| loaded.set(false));
}

#[cfg(unix)]
#[test]
fn one_unlock_lasts_across_restarts_for_as_long_as_chosen() {
    let dir = tempfile::tempdir().unwrap();
    let (program, count) = counting_op(dir.path());
    let calls = || fs::read_to_string(&count).map_or(0, |text| text.lines().count());
    let refs = vec![("A".to_owned(), "op://v/item/alpha".to_owned())];
    let week = Some(7 * DAY);
    run(async {
        restart();
        keychain::clear(keychain::VALUES);
        let (values, _) = resolve_with(&program, &refs, Some("acct-k"), false, week).await;
        assert_eq!(values, vec![("A".into(), "ALPHA".into())]);
        assert_eq!(calls(), 1);
        // Restarted (an update): read from the Keychain, 1Password not asked.
        restart();
        let (values, _) = resolve_with(&program, &refs, Some("acct-k"), false, week).await;
        assert_eq!(values, vec![("A".into(), "ALPHA".into())]);
        assert_eq!(calls(), 1);
        // Older than chosen: read again, once.
        CACHE.with(|cache| {
            for (_, at) in cache.borrow_mut().values_mut() {
                *at -= 8 * DAY;
            }
        });
        save_kept(Some(30 * DAY));
        restart();
        resolve_with(&program, &refs, Some("acct-k"), false, week).await;
        assert_eq!(calls(), 2);
        resolve_with(&program, &refs, Some("acct-k"), false, week).await;
        assert_eq!(calls(), 2);
    });
}

#[cfg(unix)]
#[test]
fn kept_until_restart_never_reaches_the_keychain() {
    let dir = tempfile::tempdir().unwrap();
    let (program, count) = counting_op(dir.path());
    let calls = || fs::read_to_string(&count).map_or(0, |text| text.lines().count());
    let refs = vec![("B".to_owned(), "op://v/item/beta".to_owned())];
    run(async {
        restart();
        keychain::save(keychain::VALUES, b"{}").unwrap();
        resolve_with(&program, &refs, Some("acct-m"), false, None).await;
        assert_eq!(
            keychain::load(keychain::VALUES),
            None,
            "cleared, nothing written"
        );
        resolve_with(&program, &refs, Some("acct-m"), false, None).await;
        assert_eq!(calls(), 1, "kept in memory");
        restart();
        resolve_with(&program, &refs, Some("acct-m"), false, None).await;
        assert_eq!(calls(), 2, "asked again after a restart");
    });
}

#[test]
fn how_long_to_keep_is_a_setting_of_its_own() {
    let home = tempfile::tempdir().unwrap();
    run(async {
        let ask = |fields: Value| {
            let request = request("env/settings", fields);
            let home = home.path().to_owned();
            async move { handle_with(Path::new("/nonexistent/op"), home, &request).await }
        };
        let said = ask(json!({"onePasswordAccount":"my.1password.com"}))
            .await
            .unwrap();
        assert_eq!(
            said["message"]["payload"]["onePasswordKeep"], "1d",
            "a day unless chosen"
        );
        let said = ask(json!({"onePasswordKeep":"30d"})).await.unwrap();
        let payload = &said["message"]["payload"];
        assert_eq!(payload["onePasswordKeep"], "30d");
        assert_eq!(
            payload["onePasswordAccount"], "my.1password.com",
            "the account left alone"
        );
        assert!(ask(json!({"onePasswordKeep":"forever"})).await.is_err());
    });
}

#[cfg(unix)]
#[test]
fn a_service_account_reads_without_the_app_or_an_account() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let said = dir.path().join("said");
    let program = dir.path().join("op");
    // A stand-in op: says which token it was run with and how, knows
    // one token only, and reads a reference as its last segment.
    let script = r#"#!/bin/sh
printf '%s|%s\n' "${OP_SERVICE_ACCOUNT_TOKEN:-app}" "$*" >> 'SAID'
case "$OP_SERVICE_ACCOUNT_TOKEN" in ''|ops_good) ;; *) echo '[ERROR] invalid service account token' >&2; exit 1;; esac
for a; do last=$a; done
case "$2 $3" in
"vault list") echo '[{"id":"v2","name":"Dev"},{"id":"v1","name":"Aries"}]' ;;
"account list") echo '[]' ;;
esac
case "$2" in
inject) perl -pe 's#\{\{ op://\S*/(\S+) \}\}#uc($1)#ge' "$last";;
read) printf '%s' "${last##*/}" | tr a-z A-Z;;
esac
"#;
    fs::write(
        &program,
        script.replace("SAID", &said.display().to_string()),
    )
    .unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    run(async {
        restart();
        let ask = |kind: &str, fields: Value| {
            let request = request(kind, fields);
            let (program, home) = (program.clone(), home.path().to_owned());
            async move { handle_with(&program, home, &request).await }
        };
        // Not a token, or one 1Password does not take: nothing kept.
        assert!(
            ask("env/op/service-account", json!({"token":"hunter2"}))
                .await
                .is_err()
        );
        let refused = ask("env/op/service-account", json!({"token":"ops_bad"})).await;
        assert!(
            refused
                .unwrap_err()
                .contains("invalid service account token")
        );
        assert_eq!(service_token(), None);
        assert_eq!(keychain::load(keychain::TOKEN), None);

        let set = ask("env/op/service-account", json!({"token":" ops_good "}))
            .await
            .unwrap();
        let payload = &set["message"]["payload"];
        assert_eq!(
            payload["onePasswordServiceAccount"]["vaults"],
            json!(["Aries", "Dev"])
        );
        assert!(
            !set.to_string().contains("ops_good"),
            "the token is never said back"
        );
        let store = fs::read_to_string(home.path().join(FILE)).unwrap();
        assert!(!store.contains("ops_good"), "nor written to env.json");
        assert_eq!(
            keychain::load(keychain::TOKEN).as_deref(),
            Some(&b"ops_good"[..])
        );

        // Read with it, whichever account a reference was picked in.
        let refs = vec![
            (
                "A".to_owned(),
                "op://Aries/item/alpha".to_owned(),
                Some("A1".to_owned()),
            ),
            ("B".to_owned(), "op://Aries/item/beta".to_owned(), None),
        ];
        let (values, failed) = resolve_each(&program, &refs, false, Some(DAY)).await;
        assert!(failed.is_empty(), "{failed:?}");
        assert_eq!(
            values,
            vec![("A".into(), "ALPHA".into()), ("B".into(), "BETA".into())]
        );
        let accounts = ask("env/op/accounts", json!({})).await.unwrap();
        assert_eq!(accounts["message"]["payload"]["serviceAccount"], true);
        let lines = fs::read_to_string(&said).unwrap();
        let read: Vec<&str> = lines
            .lines()
            .filter(|line| line.contains("inject"))
            .collect();
        assert_eq!(read.len(), 1, "both together, once: {lines}");
        assert!(read[0].starts_with("ops_good|"), "{lines}");
        assert!(!read[0].contains("--account"), "{lines}");

        // Back to the app: the token gone, what it read forgotten.
        let back = ask("env/op/service-account", json!({"token":null}))
            .await
            .unwrap();
        assert_eq!(
            back["message"]["payload"]["onePasswordServiceAccount"],
            Value::Null
        );
        assert_eq!(keychain::load(keychain::TOKEN), None);
        assert!(CACHE.with(|cache| cache.borrow().is_empty()));
        let lines_before = fs::read_to_string(&said).unwrap().lines().count();
        resolve_each(&program, &refs, false, Some(DAY)).await;
        let lines = fs::read_to_string(&said).unwrap();
        assert!(
            lines
                .lines()
                .skip(lines_before)
                .all(|line| line.starts_with("app|")),
            "{lines}"
        );
    });
}

#[test]
fn settings_show_why_a_reference_could_not_be_read() {
    let key = cache_key(None, "op://v/shown/field");
    FAILED.with(|failed| {
        failed
            .borrow_mut()
            .insert(key, ("item not found".to_owned(), Instant::now()))
    });
    let store = json!({"vars":[
        {"name":"X","value":"op://v/shown/field"},
        {"name":"Y","value":"plain"}
    ]});
    let listed = shown(&store);
    assert_eq!(listed["vars"][0]["readError"], "item not found");
    assert_eq!(listed["vars"][1]["readError"], Value::Null);
    forget_all();
    assert_eq!(shown(&store)["vars"][0]["readError"], Value::Null);
}

#[cfg(unix)]
#[test]
fn picking_from_1password_sees_names_and_references_never_values() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let program = dir.path().join("op");
    let script = r#"#!/bin/sh
printf '%s\n' "$*" >> 'ARGS'
case "$2 $3" in
"account list") echo '[{"url":"my.1password.com","email":"me@example.com","user_uuid":"U1","account_uuid":"A1"},{"url":"team.1password.com","email":"me@team.example","user_uuid":"U2","account_uuid":"A2"}]' ;;
"account get") case "$*" in *A1*) echo '{"id":"A1","name":"Our family","type":"FAMILY","domain":"my"}' ;; *) exit 1 ;; esac ;;
"item list") echo '[{"id":"i2","title":"zeta","category":"LOGIN","vault":{"id":"v1","name":"Private"}},{"id":"i1","title":"Teable Ops","category":"API_CREDENTIAL","vault":{"id":"v1","name":"Private"},"additional_information":"x"}]' ;;
"item get") echo '{"id":"i1","title":"Teable Ops","vault":{"id":"v1","name":"Private"},"fields":[
 {"id":"f1","type":"CONCEALED","label":"SIGNOZ_API_KEY","value":"VERY-SECRET-1","reference":"op://Private/Teable Ops/SIGNOZ_API_KEY"},
 {"id":"f2","type":"STRING","label":"empty","value":"","reference":"op://Private/Teable Ops/empty"},
 {"id":"f3","type":"CONCEALED","label":"token","section":{"id":"s","label":"Prod"},"value":"VERY-SECRET-2","reference":"op://Private/Teable Ops/Prod/token"},
 {"id":"notesPlain","type":"STRING","purpose":"NOTES","label":"notesPlain"}]}' ;;
esac
"#;
    let args = dir.path().join("args");
    fs::write(
        &program,
        script.replace("ARGS", &args.display().to_string()),
    )
    .unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    let home = tempfile::tempdir().unwrap();
    let ask = |kind: &str, fields: Value| {
        let (program, home) = (program.clone(), home.path().to_owned());
        let request = request(kind, fields);
        async move { handle_with(&program, home, &request).await.unwrap()["message"]["payload"].clone() }
    };
    run(async {
        let accounts = ask("env/op/accounts", json!({})).await;
        assert_eq!(
            accounts["accounts"][1]["id"], "A2",
            "an account is its own id"
        );
        assert_eq!(accounts["accounts"][0]["name"], Value::Null, "not asked");
        assert_eq!(accounts["selected"], Value::Null);
        let detailed = ask("env/op/accounts", json!({"details":true})).await;
        assert_eq!(detailed["accounts"][0]["name"], "Our family");
        assert_eq!(detailed["accounts"][0]["type"], "FAMILY");
        assert_eq!(
            detailed["accounts"][1]["name"],
            Value::Null,
            "op could not say"
        );
        assert_eq!(detailed["accounts"][1]["short"], "A2");
        // Told once, kept for good: op is not asked about it again.
        let asked_before = fs::read_to_string(&args)
            .unwrap()
            .matches("account get")
            .count();
        let later = ask("env/op/accounts", json!({"details":true})).await;
        assert_eq!(later["accounts"][0]["name"], "Our family");
        let asked_after = fs::read_to_string(&args)
            .unwrap()
            .matches("account get")
            .count();
        assert_eq!(
            asked_after,
            asked_before + 1,
            "only the one op could not say is asked again"
        );
        let kept: Value =
            serde_json::from_slice(&fs::read(home.path().join(FILE)).unwrap()).unwrap();
        assert_eq!(kept["onePasswordAccounts"]["A1"]["name"], "Our family");
        // Chosen by its user id before: taken as its account's id now.
        ask("env/settings", json!({"onePasswordAccount":"U2"})).await;
        let migrated = ask("env/op/accounts", json!({})).await;
        assert_eq!(migrated["selected"], "A2");
        // A name learned by its user id before is kept, op not asked.
        let mut store: Value =
            serde_json::from_slice(&fs::read(home.path().join(FILE)).unwrap()).unwrap();
        store["onePasswordAccounts"]["U2"] = json!({"name":"Team","type":"TEAM"});
        fs::write(home.path().join(FILE), store.to_string()).unwrap();
        let asked_before = fs::read_to_string(&args).unwrap();
        let carried = ask("env/op/accounts", json!({"details":true})).await;
        assert_eq!(carried["accounts"][1]["name"], "Team");
        assert_eq!(
            fs::read_to_string(&args)
                .unwrap()
                .matches("account get")
                .count(),
            asked_before.matches("account get").count()
        );
        let kept: Value =
            serde_json::from_slice(&fs::read(home.path().join(FILE)).unwrap()).unwrap();
        assert_eq!(kept["onePasswordAccounts"]["A2"]["name"], "Team");
        assert_eq!(kept["onePasswordAccounts"].get("U2"), None);
        let items = ask("env/op/items", json!({})).await;
        assert_eq!(items["items"][0]["title"], "Teable Ops", "sorted by title");
        assert_eq!(items["items"][0].get("additional_information"), None);
        let fields = ask("env/op/fields", json!({"itemId":"i1","vaultId":"v1"})).await;
        let text = fields.to_string();
        assert!(!text.contains("VERY-SECRET"), "{text}");
        let labels: Vec<_> = fields["fields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["label"].clone())
            .collect();
        assert_eq!(labels, vec![json!("SIGNOZ_API_KEY"), json!("token")]);
        assert_eq!(fields["fields"][1]["section"], "Prod");
        // The account chosen is the one asked; an id is never a flag.
        let asked = fs::read_to_string(&args).unwrap();
        assert!(
            asked.contains("item get i1 --format=json --vault v1 --account=A2"),
            "{asked}"
        );
        let flag = handle_with(
            &program,
            home.path().to_owned(),
            &request("env/op/fields", json!({"itemId":"--help"})),
        )
        .await;
        assert!(flag.is_err());
        // Several set at once, or none when one cannot be.
        let bad = handle_with(
            &program,
            home.path().to_owned(),
            &request(
                "env/import",
                json!({"vars":[
            {"name":"SIGNOZ_API_KEY","value":"op://Private/Teable Ops/SIGNOZ_API_KEY"},
            {"name":"PATH","value":"op://Private/Teable Ops/Prod/token"}]}),
            ),
        )
        .await;
        assert!(bad.is_err());
        assert!(for_agents(home.path()).1.is_empty());
        ask(
            "env/import",
            json!({"vars":[
            {"name":"SIGNOZ_API_KEY","value":"op://Private/Teable Ops/SIGNOZ_API_KEY","account":"A1"},
            {"name":"TEABLE_OPS_TOKEN","value":"op://Private/Teable Ops/Prod/token"}]}),
        )
        .await;
        // Each is read from the account it was picked from; one with
        // none, from the default.
        let account_of = |name: &str| {
            for_agents(home.path())
                .1
                .into_iter()
                .find(|(n, _, _)| n == name)
                .unwrap()
                .2
        };
        assert_eq!(account_of("SIGNOZ_API_KEY").as_deref(), Some("A1"));
        assert_eq!(account_of("TEABLE_OPS_TOKEN").as_deref(), Some("A2"));
        ask("env/settings", json!({"onePasswordAccount":""})).await;
        assert_eq!(
            account_of("SIGNOZ_API_KEY").as_deref(),
            Some("A1"),
            "the default changing does not move it"
        );
        assert_eq!(account_of("TEABLE_OPS_TOKEN"), None);
        // Renamed, it stays in its account; given a new reference, it
        // is in the one it is given with.
        ask(
            "env/set",
            json!({"name":"SIGNOZ_KEY","previous":"SIGNOZ_API_KEY","secret":true}),
        )
        .await;
        assert_eq!(account_of("SIGNOZ_KEY").as_deref(), Some("A1"));
        assert_eq!(ask("env/list", json!({})).await["vars"][0]["account"], "A1");
        ask(
            "env/set",
            json!({"name":"SIGNOZ_KEY","value":"op://Private/Other/key","secret":true}),
        )
        .await;
        assert_eq!(account_of("SIGNOZ_KEY"), None);
        // The picker may look in an account other than the default.
        ask("env/op/items", json!({"account":"A1"})).await;
        assert!(
            fs::read_to_string(&args)
                .unwrap()
                .contains("item list --format=json --account=A1")
        );
        let flag = handle_with(
            &program,
            home.path().to_owned(),
            &request("env/op/items", json!({"account":"--help"})),
        )
        .await;
        assert!(flag.is_err());
    });
}

#[cfg(unix)]
#[test]
fn several_items_fields_are_asked_of_op_together() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let program = dir.path().join("op");
    // Given its items on stdin, op says them one after another, in its
    // own order; the tags of each are listed.
    let script = r#"#!/bin/sh
printf '%s\n' "$*" >> 'ARGS'
case "$2 $3 $4" in
"item list --format=json") echo '[{"id":"i1","title":"SigNoz","tags":["aries"],"vault":{"id":"v1","name":"Private"}}]' ;;
"item get -") cat > 'STDIN'; printf '%s\n%s\n' \
 '{"id":"i2","title":"PostHog","vault":{"id":"v2","name":"Ops"},"fields":[{"id":"k","type":"CONCEALED","label":"api key","value":"SECRET-2","reference":"op://Ops/PostHog/api key"}]}' \
 '{"id":"i1","title":"SigNoz","vault":{"id":"v1","name":"Private"},"fields":[{"id":"t","type":"CONCEALED","label":"SIGNOZ_API_KEY","value":"SECRET-1","reference":"op://Private/SigNoz/SIGNOZ_API_KEY"}]}' ;;
*) exit 1 ;;
esac
"#;
    let args = dir.path().join("args");
    let stdin = dir.path().join("stdin");
    fs::write(
        &program,
        script
            .replace("ARGS", &args.display().to_string())
            .replace("STDIN", &stdin.display().to_string()),
    )
    .unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    let home = tempfile::tempdir().unwrap();
    run(async {
        let ask = |kind: &str, fields: Value| {
            let request = request(kind, fields);
            let (program, home) = (program.clone(), home.path().to_owned());
            async move { handle_with(&program, home, &request).await }
        };
        let items = ask("env/op/items", json!({})).await.unwrap();
        assert_eq!(
            items["message"]["payload"]["items"][0]["tags"],
            json!(["aries"])
        );
        let got = ask(
            "env/op/fields",
            json!({"items":[{"itemId":"i1","vaultId":"v1"},{"itemId":"i2","vaultId":"v2"}]}),
        )
        .await
        .unwrap()["message"]["payload"]
            .clone();
        let text = got.to_string();
        assert!(!text.contains("SECRET-"), "{text}");
        assert_eq!(
            got["items"][0]["item"]["title"], "SigNoz",
            "in the order asked"
        );
        assert_eq!(
            got["items"][1]["fields"][0]["reference"],
            "op://Ops/PostHog/api key"
        );
        let given: Value = serde_json::from_slice(&fs::read(&stdin).unwrap()).unwrap();
        assert_eq!(given[1], json!({"id":"i2","vault":{"id":"v2"}}));
        let asked = fs::read_to_string(&args).unwrap();
        assert_eq!(asked.matches("item get").count(), 1, "{asked}");
        // An id is never a flag; none, or too many, are refused.
        for items in [
            json!([{"itemId":"--help","vaultId":"v1"}]),
            json!([]),
            json!(vec![json!({"itemId":"i1","vaultId":"v1"}); MANY_ITEMS + 1]),
        ] {
            assert!(
                ask("env/op/fields", json!({ "items": items }))
                    .await
                    .is_err()
            );
        }
    });
}

#[test]
fn an_environment_s_secret_is_written_by_its_id_and_name() {
    assert_eq!(
        environment_reference("op-env://6ijsqfx/API_KEY"),
        Some(("6ijsqfx", "API_KEY"))
    );
    assert!(is_reference("op-env://6ijsqfx/API_KEY"));
    for not in [
        "op-env://",
        "op-env://6ij/",
        "op-env:///API_KEY",
        "op-env://-x/API_KEY",
        "op-env://6ij/A/B",
        "op-env://6ij sq/API_KEY",
    ] {
        assert!(!is_reference(not), "{not}");
    }
}

#[cfg(unix)]
#[test]
fn an_environment_s_secrets_are_picked_by_name_and_read_together() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let program = dir.path().join("op");
    let script = r#"#!/bin/sh
printf '%s\n' "$*" >> 'ARGS'
case "$*" in
*--version*) echo 2.43.0 ;;
*"environment list --help"*) ;;
*"environment list --format=json"*) echo '[{"id":"zz9","name":"Staging","content_version":3},{"id":"env1","name":"api","content_version":1}]' ;;
*"environment secret list env1 --format=json --reveal"*) echo '[{"name":"API_KEY","value":"SECRET-ENV-1","concealed":true},{"name":"LOG_LEVEL","value":"debug-plain","concealed":false}]' ;;
*"environment secret list env1 --format=json"*) echo '[{"name":"API_KEY","value":"","concealed":true},{"name":"LOG_LEVEL","value":"debug-plain","concealed":false}]' ;;
*) exit 1 ;;
esac
"#;
    let args = dir.path().join("args");
    fs::write(
        &program,
        script.replace("ARGS", &args.display().to_string()),
    )
    .unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    let home = tempfile::tempdir().unwrap();
    let ask = |kind: &str, fields: Value| {
        let (program, home) = (program.clone(), home.path().to_owned());
        let request = request(kind, fields);
        async move { handle_with(&program, home, &request).await }
    };
    run(async {
        let status = ask("env/op/status", json!({})).await.unwrap()["message"]["payload"].clone();
        assert_eq!(status["version"], "2.43.0");
        assert_eq!(status["environments"], true);
        let listed =
            ask("env/op/environments", json!({})).await.unwrap()["message"]["payload"].clone();
        assert_eq!(listed["environments"][0]["name"], "api", "sorted by name");
        assert_eq!(listed["environments"][0].get("content_version"), None);
        let picked = ask("env/op/environment", json!({"environmentId":"env1"}))
            .await
            .unwrap()["message"]["payload"]
            .clone();
        let text = picked.to_string();
        assert!(
            !text.contains("SECRET-ENV") && !text.contains("debug-plain"),
            "{text}"
        );
        assert_eq!(picked["secrets"][0]["reference"], "op-env://env1/API_KEY");
        assert_eq!(picked["secrets"][1]["concealed"], false);
        assert!(
            ask("env/op/environment", json!({"environmentId":"--help"}))
                .await
                .is_err()
        );

        ask(
            "env/import",
            json!({"vars":[
                {"name":"API_KEY","value":"op-env://env1/API_KEY","environment":"api"},
                {"name":"APP_LOG_LEVEL","value":"op-env://env1/LOG_LEVEL","environment":"api"},
                {"name":"GONE","value":"op-env://env1/GONE","environment":"api"}]}),
        )
        .await
        .unwrap();
        let shown = ask("env/list", json!({})).await.unwrap()["message"]["payload"].clone();
        assert_eq!(shown["vars"][0]["source"], "1password");
        assert_eq!(shown["vars"][0]["environment"], "api");
        // Renamed, it keeps the Environment it is shown by.
        ask(
            "env/set",
            json!({"name":"KEY","previous":"API_KEY","secret":true}),
        )
        .await
        .unwrap();
        let shown = ask("env/list", json!({})).await.unwrap()["message"]["payload"].clone();
        assert_eq!(shown["vars"][0]["environment"], "api");

        // Saved again as it is (the form sends its value back), too.
        ask(
            "env/set",
            json!({"name":"KEY","value":"op-env://env1/API_KEY","secret":true}),
        )
        .await
        .unwrap();
        let shown = ask("env/list", json!({})).await.unwrap()["message"]["payload"].clone();
        assert_eq!(shown["vars"][0]["environment"], "api");

        // Read for an agent: the Environment once, for all of its.
        let before = fs::read_to_string(&args)
            .unwrap()
            .matches("--reveal")
            .count();
        let (values, failed) =
            resolve_each(&program, &for_agents(home.path()).1, true, Some(7 * DAY)).await;
        assert_eq!(
            fs::read_to_string(&args)
                .unwrap()
                .matches("--reveal")
                .count(),
            before + 1
        );
        assert!(values.contains(&("KEY".to_owned(), "SECRET-ENV-1".to_owned())));
        assert!(values.contains(&("APP_LOG_LEVEL".to_owned(), "debug-plain".to_owned())));
        assert_eq!(failed.len(), 1);
        assert!(
            failed[0].1.contains("not in this 1Password Environment"),
            "{failed:?}"
        );
        assert!(
            ask(
                "env/set",
                json!({"name":"X","value":"op-env://bad id/X","secret":true})
            )
            .await
            .is_err()
        );
    });
}

#[cfg(unix)]
#[test]
fn an_older_cli_is_said_not_to_know_environments() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let program = dir.path().join("op");
    fs::write(
        &program,
        "#!/bin/sh\ncase \"$*\" in *--version*) echo 2.41.1 ;; *) echo '[ERROR] unknown command \"environment\" for \"op\"' >&2; exit 1 ;; esac\n",
    )
    .unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    run(async {
        let status = op_status(&program).await;
        assert_eq!(status["version"], "2.41.1");
        assert_eq!(status["environments"], false);
        assert_eq!(status["via"], "aries");
        let missing = op_status(&dir.path().join("none")).await;
        assert_eq!(missing["installed"], false);
    });
}

#[cfg(unix)]
#[test]
fn op_is_asked_again_when_it_could_not_reach_the_app() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let program = dir.path().join("op");
    let script = r#"#!/bin/sh
echo x >> 'TRIES'
if [ "$(wc -l < 'TRIES')" -lt 2 ]; then
  echo "[ERROR] 2026/12/08 12:00:00 connecting to desktop app: 1Password CLI couldn't connect to the 1Password desktop app." >&2; exit 1
fi
case "$*" in *missing*) echo '[ERROR] 2026/12/08 12:00:00 item not found' >&2; exit 1 ;; esac
printf ok
"#;
    let tries = dir.path().join("tries");
    fs::write(
        &program,
        script.replace("TRIES", &tries.display().to_string()),
    )
    .unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    run(async {
        assert_eq!(
            run_op(&program, &["read".into(), "op://v/i/f".into()]).await,
            Ok("ok".into())
        );
        assert_eq!(fs::read_to_string(&tries).unwrap().lines().count(), 2);
        // Anything else is said at once.
        let missing = run_op(&program, &["read".into(), "op://v/missing/f".into()]).await;
        assert_eq!(missing, Err("item not found".into()));
        assert_eq!(fs::read_to_string(&tries).unwrap().lines().count(), 3);
    });
}

#[test]
fn op_s_complaint_is_its_words() {
    assert_eq!(
        op_error("[ERROR] 2026/12/08 12:01:02 \"op://v/i/f\" isn't an item in the vault\n"),
        "\"op://v/i/f\" isn't an item in the vault"
    );
    assert_eq!(
        op_error("warming up\n[ERROR] 2026/12/08 not signed in\n\n"),
        "not signed in"
    );
    assert_eq!(op_error(""), "");
}

#[test]
fn the_agent_is_told_names_never_values() {
    assert_eq!(hint(&[]), None);
    let told = hint(&["SIGNOZ_API_KEY", "POSTHOG_KEY"]).unwrap();
    assert!(told.contains("SIGNOZ_API_KEY, POSTHOG_KEY"));
    assert!(told.contains("never print"));
}

#[test]
fn an_agent_s_variables_come_over_by_name_their_values_never_shown() {
    let home = tempfile::tempdir().unwrap();
    let claude = home.path().join("claude");
    fs::create_dir_all(&claude).unwrap();
    fs::write(
        claude.join("settings.json"),
        r#"{"env":{"SIGNOZ_URL":"https://signoz.example","SIGNOZ_API_KEY":"s3cr3t","ANTHROPIC_MODEL":"x"}}"#,
    )
    .unwrap();
    fs::write(
        home.path().join("config.json"),
        json!({"providers":{"claude":{"env":{"CLAUDE_CONFIG_DIR":claude}}}}).to_string(),
    )
    .unwrap();
    run(async {
        let listed = handle(home.path().to_owned(), &request("env/agents", json!({})))
            .await
            .unwrap();
        assert!(!listed.to_string().contains("s3cr3t"));
        let vars = listed["message"]["payload"]["sources"][0]["vars"].clone();
        let var = |name: &str| {
            vars.as_array()
                .unwrap()
                .iter()
                .find(|var| var["name"] == name)
                .cloned()
                .unwrap()
        };
        assert_eq!(var("SIGNOZ_URL")["secret"], false);
        assert_eq!(var("SIGNOZ_API_KEY")["secret"], true);
        assert!(var("ANTHROPIC_MODEL")["refused"].is_string());
        let refused = handle(
            home.path().to_owned(),
            &request(
                "env/agents/import",
                json!({"from":"claude","vars":[{"name":"SIGNOZ_URL"},{"name":"ANTHROPIC_MODEL"}]}),
            ),
        )
        .await;
        assert!(refused.is_err());
        assert!(
            read_store(home.path()).unwrap()["vars"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        let imported = handle(
            home.path().to_owned(),
            &request(
                "env/agents/import",
                json!({"from":"claude","vars":[{"name":"SIGNOZ_URL","secret":false},
                    {"name":"SIGNOZ_API_KEY","secret":true}]}),
            ),
        )
        .await
        .unwrap();
        assert!(!imported.to_string().contains("s3cr3t"));
        let (plain, _) = for_agents(home.path());
        assert_eq!(
            plain,
            [
                ("SIGNOZ_URL", "https://signoz.example"),
                ("SIGNOZ_API_KEY", "s3cr3t")
            ]
            .map(|(n, v)| (n.to_owned(), v.to_owned()))
        );
        let again = handle(home.path().to_owned(), &request("env/agents", json!({})))
            .await
            .unwrap();
        let set: Vec<_> = again["message"]["payload"]["sources"][0]["vars"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|var| var["set"] == true)
            .map(|var| var["name"].clone())
            .collect();
        assert_eq!(set, [json!("SIGNOZ_URL"), json!("SIGNOZ_API_KEY")]);
    });
}
