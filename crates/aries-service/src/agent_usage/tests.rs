use super::*;

fn gemini() -> Value {
    json!({"name":"Gemini models","buckets":[
        {"id":"gemini-weekly","window":"weekly","remaining_fraction":0.25,"reset_time":"2026-12-07T00:00:00Z"},
        // An untouched limit: its window has not started.
        {"id":"gemini-5h","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]})
}

fn others() -> Value {
    json!({"name":"Claude and GPT models","buckets":[{"id":"3p-weekly","window":"weekly","remaining_fraction":0.9}]})
}

#[test]
fn all_model_groups_stay_in_one_entry_sorted_by_model_family() {
    let read = antigravity_entry(
        "antigravity",
        "Antigravity",
        &json!({"groups":[others(), gemini()]}),
    );
    assert_eq!(read["providerId"], "antigravity");
    assert_eq!(read["family"], "antigravity");
    assert_eq!(read["displayName"], "Antigravity");
    assert_eq!(
        read["windows"],
        json!([
            {"id":"gemini-5h","kind":"session","label":"Gemini models · 5h","group":"Gemini models","usedPct":0.0,"resetsAt":null},
            {"id":"gemini-weekly","kind":"weekly","label":"Gemini models · Weekly","group":"Gemini models","usedPct":75.0,"resetsAt":"2026-12-07T00:00:00Z"},
            {"id":"3p-weekly","kind":"weekly","label":"Claude and GPT models · Weekly","group":"Claude and GPT models","usedPct":10.0,"resetsAt":null}
        ])
    );
    let only = antigravity_entry("parker", "Parker", &json!({"groups":[gemini()]}));
    assert_eq!(only["providerId"], "parker");
    assert_eq!(only["displayName"], "Parker");
    assert_eq!(only["windows"][0]["label"], "Session");
    assert_eq!(only["windows"][1]["label"], "Weekly");
    assert_eq!(
        display_label("antigravity", &json!({}), "antigravity", "Antigravity"),
        "Antigravity"
    );
    assert_eq!(
        display_label("parker", &json!({}), "antigravity", "Antigravity"),
        "parker"
    );
    assert_eq!(
        display_label(
            "parker",
            &json!({"label": "  "}),
            "antigravity",
            "Antigravity"
        ),
        "parker"
    );
    assert_eq!(
        display_label(
            "parker",
            &json!({"label": "Parker"}),
            "antigravity",
            "Antigravity"
        ),
        "Parker"
    );
}

#[test]
fn versions_are_read_and_compared() {
    assert_eq!(version("1.5.23\n"), Some((1, 5, 23)));
    assert_eq!(version("agy 1.6"), Some((1, 6, 0)));
    assert_eq!(version("unknown"), None);
    assert!(version("1.5.21").unwrap() < USAGE_SINCE);
    assert!(version("1.5.22").unwrap() >= USAGE_SINCE);
}

#[test]
fn grok_s_usage_and_billing_are_read() {
    let said = json!({"type":"planUsage","planName":"SuperGrok","usage":{"period":"weekly","usedPercent":37.5,"resetsAtMs":1796601600000u64}});
    assert_eq!(
        grok_windows(&said),
        vec![
            json!({"id":"weekly","label":"Weekly","usedPct":37.5,"resetsAt":"2026-12-07T00:00:00Z"})
        ]
    );
    let billing = json!({"result":{"subscriptionTier":"SuperGrok Heavy","config":{"isUnifiedBillingUser":true,"currentPeriod":{
        "type":WEEKLY,"creditUsagePercent":12.5,"end":"2026-12-08T00:00:00Z"}}}});
    assert_eq!(
        grok_billing(Some(&billing)),
        (
            Some("SuperGrok Heavy".to_owned()),
            vec![
                json!({"id":"weekly","label":"Weekly","usedPct":12.5,"resetsAt":"2026-12-08T00:00:00Z"})
            ]
        )
    );
    // Used of a limit, where no percentage is said; and nothing where neither is.
    let spent = json!({"config":{"billingPeriodEnd":"2027-01-01T00:00:00Z","monthlyLimit":{"val":"200"},"totalUsed":{"val":50}}});
    assert_eq!(
        grok_billing(Some(&spent)).1,
        vec![
            json!({"id":"period","label":"Billing period","usedPct":25.0,"resetsAt":"2027-01-01T00:00:00Z"})
        ]
    );
    assert_eq!(
        grok_billing(Some(&json!({"config":{}}))),
        (None, Vec::new())
    );
    assert_eq!(grok_billing(None), (None, Vec::new()));
}

#[test]
fn each_provider_of_a_family_that_is_on_is_read() {
    let config = json!({"providers":{"work":{"extends":"antigravity","label":"Work"},"codex":{},"grok":{"enabled":false}}});
    let names = |family| {
        providers(&config, family)
            .into_iter()
            .map(|(name, _)| name)
            .collect::<Vec<_>>()
    };
    assert_eq!(names("antigravity"), ["antigravity", "work"]);
    assert!(names("grok").is_empty());
}

fn signed_with_method(folder: &Path, method: &str, status: Option<&str>, token: bool) -> Value {
    let app = folder.join(provider::ops::transcript::ANTIGRAVITY_APP_DATA);
    std::fs::create_dir_all(&app).unwrap();
    let _ = std::fs::remove_file(app.join(TOKEN));
    if token {
        std::fs::write(app.join(TOKEN), "{}").unwrap();
    }
    let _ = std::fs::remove_file(app.join(provider::ops::transcript::ANTIGRAVITY_AUTH_STATE_FILE));
    if let Some(status) = status {
        std::fs::write(
            app.join(provider::ops::transcript::ANTIGRAVITY_AUTH_STATE_FILE),
            json!({"authMethod":method,"status":status}).to_string(),
        )
        .unwrap();
    }
    json!({"authMethod":method,"env":{"GEMINI_HOME":folder}})
}

fn signed(folder: &Path, status: Option<&str>, token: bool) -> Value {
    signed_with_method(folder, "oauth-personal", status, token)
}

#[test]
fn a_sign_in_is_read_from_the_token_file_else_the_keyring_of_the_built_in_provider() {
    let dir = tempfile::tempdir().unwrap();
    let settings = signed(dir.path(), Some("authenticated"), true);
    assert!(matches!(
        sign_in("antigravity", &settings),
        Some(SignIn::File(_))
    ));
    assert!(matches!(sign_in("work", &settings), Some(SignIn::File(_))));
    // `oauth-personal` uses per-profile file storage, so without a token file it is not read
    // from the shared OS keyring (neither for the built-in nor for an added account).
    let personal_no_file = signed(dir.path(), Some("authenticated"), false);
    assert_eq!(sign_in("antigravity", &personal_no_file), None);
    assert_eq!(sign_in("work", &personal_no_file), None);
    // `oauth-business` may keep its token in the OS keyring: only the built-in provider reads it.
    let business_keyring =
        signed_with_method(dir.path(), "oauth-business", Some("authenticated"), false);
    assert_eq!(
        sign_in("antigravity", &business_keyring),
        Some(SignIn::Keyring)
    );
    assert_eq!(sign_in("work", &business_keyring), None);
    // Another account without GEMINI_HOME does not fall back to the default profile.
    assert_eq!(sign_in("work", &json!({})), None);
    // Never found signed in, or signed out.
    assert_eq!(
        sign_in("antigravity", &signed(dir.path(), None, false)),
        None
    );
    assert_eq!(
        sign_in(
            "antigravity",
            &signed(dir.path(), Some("unauthenticated"), true)
        ),
        None
    );
    // A key has no plan of the account's to read.
    let mut keyed = signed(dir.path(), Some("authenticated"), true);
    keyed["authMethod"] = json!("gemini-api-key");
    assert_eq!(sign_in("antigravity", &keyed), None);
}

/// An `agy` that says its version and, for `usage --json`, a summary
/// and where it found its sign-in.
#[cfg(unix)]
fn fake_agy(dir: &Path, version: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join("agy");
    let seen = dir.join("seen");
    let said = json!({"status":"SUCCESS","command":{"name":"usage","data":{"groups":[gemini()]}}});
    std::fs::write(
        &path,
        format!(
            "#!/bin/sh\n[ \"$1\" = \"--version\" ] && echo {version} && exit 0\n\
             [ \"$1 $2\" = \"usage --json\" ] || exit 9\n\
             if [ -f \"$HOME/.gemini/antigravity-cli/{TOKEN}\" ]; then echo \"file|$HOME|$GEMINI_HOME|${{AGY_CLI_FORCE_FILE_TOKEN_STORAGE:-none}}\" > '{}';\n\
             else echo \"keyring|$HOME|$GEMINI_HOME|${{AGY_CLI_FORCE_FILE_TOKEN_STORAGE:-none}}\" > '{}'; fi\n\
             echo '{said}'\n",
            seen.display(),
            seen.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

#[cfg(unix)]
#[tokio::test]
async fn agy_is_asked_with_a_copy_of_the_token_else_as_it_is() {
    let dir = tempfile::tempdir().unwrap();
    let service = dir.path().join("service");
    let folder = dir.path().join("profile");
    let agy = fake_agy(dir.path(), "1.5.23");
    let mut settings = signed(&folder, Some("authenticated"), true);
    settings["command"] = json!([agy]);
    let read = antigravity_usage("antigravity", &settings, &service)
        .await
        .expect("entry");
    assert_eq!(read["windows"][1]["usedPct"], 75.0, "{read:?}");
    let seen = std::fs::read_to_string(dir.path().join("seen")).unwrap();
    let (private, copy) = copied(&service, "antigravity");
    assert_eq!(seen.trim(), format!("file|{}||1", private.display()));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&copy).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    // A second `oauth-personal` profile keeps its own isolated token copy and env flag.
    let parker_folder = dir.path().join("parker");
    let mut parker_settings = signed(&parker_folder, Some("authenticated"), true);
    parker_settings["command"] = json!([agy]);
    parker_settings["label"] = json!("Parker");
    let parker_read = antigravity_usage("parker", &parker_settings, &service)
        .await
        .expect("parker entry");
    assert_eq!(parker_read["providerId"], "parker");
    assert_eq!(parker_read["displayName"], "Parker");
    let seen = std::fs::read_to_string(dir.path().join("seen")).unwrap();
    let (parker_private, parker_copy) = copied(&service, "parker");
    assert_eq!(seen.trim(), format!("file|{}||1", parker_private.display()));
    assert_ne!(parker_copy, copy);
    // `oauth-business` token in the keyring: the person's own home, no file-storage override, and no copy kept.
    let mut settings = signed_with_method(&folder, "oauth-business", Some("authenticated"), false);
    settings["command"] = json!([agy]);
    let read = antigravity_usage("antigravity", &settings, &service)
        .await
        .expect("entry");
    assert_eq!(read["windows"][1]["usedPct"], 75.0, "{read:?}");
    let seen = std::fs::read_to_string(dir.path().join("seen")).unwrap();
    // (`keyring` or `file`, as the person's own home has it.)
    assert!(
        seen.trim()
            .ends_with(&format!("|{}||none", std::env::var("HOME").unwrap())),
        "{seen}"
    );
    assert!(!copy.exists());
    // An older CLI is asked nothing and says to update.
    std::fs::remove_file(dir.path().join("seen")).unwrap();
    let mut settings = signed(&folder, Some("authenticated"), true);
    settings["command"] = json!([fake_agy(dir.path(), "1.5.14")]);
    let read = antigravity_usage("antigravity", &settings, &service)
        .await
        .expect("update entry");
    assert_eq!(read["error"], UPDATE);
    assert_eq!(
        read["updateProgram"],
        dir.path().join("agy").display().to_string()
    );
    assert!(!dir.path().join("seen").exists());
    // Signed out: nothing, and the copy goes.
    let mut settings = signed(&folder, Some("unauthenticated"), true);
    settings["command"] = json!([agy]);
    assert!(
        antigravity_usage("antigravity", &settings, &service)
            .await
            .is_none()
    );
    assert!(!copy.exists());
}

#[test]
fn safe_dir_key_avoids_separator_underscore_and_case_collisions() {
    assert_ne!(safe_dir_key("team/work"), safe_dir_key("team_work"));
    assert_ne!(safe_dir_key("team\\work"), safe_dir_key("team/work"));
    assert_ne!(safe_dir_key("a_2fb"), safe_dir_key("a/b"));
    assert_ne!(
        safe_dir_key("Work").to_ascii_lowercase(),
        safe_dir_key("work").to_ascii_lowercase()
    );
}

#[tokio::test]
async fn antigravity_usage_cleans_up_legacy_token_copy_on_upgrade_and_sign_out() {
    let dir = tempfile::tempdir().unwrap();
    let service = dir.path().join("service");
    let folder = dir.path().join("team-work");
    let legacy = legacy_copied(&service, "team_work");
    std::fs::create_dir_all(legacy.parent().unwrap()).unwrap();
    std::fs::write(&legacy, "stale-oauth-token").unwrap();
    assert!(legacy.is_file());

    // Even when signed out, the stale legacy OAuth token copy is removed.
    let settings = signed(&folder, Some("unauthenticated"), true);
    assert!(
        antigravity_usage("team_work", &settings, &service)
            .await
            .is_none()
    );
    assert!(!legacy.exists());
}

#[test]
fn antigravity_cache_key_changes_on_sign_out_and_token_update() {
    let dir = tempfile::tempdir().unwrap();
    let settings = signed(dir.path(), Some("authenticated"), true);
    let k1 = antigravity_cache_key("parker", &settings);
    // Replacing the token file with a different payload invalidates the cache key.
    let token = dir
        .path()
        .join(provider::ops::transcript::ANTIGRAVITY_APP_DATA)
        .join(TOKEN);
    std::fs::write(&token, "{\"token\":{\"access_token\":\"next\"}}").unwrap();
    let k2 = antigravity_cache_key("parker", &settings);
    assert_ne!(k1, k2);
    // Signing out also changes the cache key immediately.
    let signed_out = signed(dir.path(), Some("unauthenticated"), true);
    let k3 = antigravity_cache_key("parker", &signed_out);
    assert_ne!(k2, k3);
}

#[cfg(unix)]
#[test]
fn write_private_replaces_atomically_with_0600_mode() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("sub/token");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, b"old").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o644)).unwrap();

    write_private(&target, b"secret-token-v2").unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"secret-token-v2");
    let mode = std::fs::metadata(&target).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "token file must be mode 0600");
    let leftover_tmps: Vec<_> = std::fs::read_dir(target.parent().unwrap())
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(leftover_tmps.is_empty(), "temp file must be renamed away");
}
