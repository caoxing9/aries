use super::*;
use std::time::Duration;

fn set_mtime_secs_ago(path: &Path, secs_ago: u64) {
    let target = SystemTime::now()
        .checked_sub(Duration::from_secs(secs_ago))
        .unwrap_or(UNIX_EPOCH);
    let file = fs::File::options().write(true).open(path).unwrap();
    file.set_modified(target).unwrap();
}

#[test]
fn kept_in_order_and_named() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let png = base64::engine::general_purpose::STANDARD.encode([1u8, 2, 3]);
    let jpg = base64::engine::general_purpose::STANDARD.encode([4u8, 5]);
    let names = keep(
        home,
        "a1",
        "m1",
        &[
            json!({"data":png,"mimeType":"image/png","name":"shot [1].png"}),
            json!({"data":"not base64!","mimeType":"image/png","name":"bad.png"}),
            json!({"data":jpg,"mimeType":"image/jpeg","name":""}),
        ],
    );
    assert_eq!(
        names,
        vec!["shot  1 .png".to_owned(), "image-2.jpg".to_owned()]
    );
    let found = kept(home, "a1", "m1");
    assert_eq!(found.len(), 2);
    assert_eq!(found[0]["mimeType"], "image/png");
    assert_eq!(found[0]["data"], png);
    assert_eq!(found[1]["mimeType"], "image/jpeg");
    assert!(kept(home, "a1", "m2").is_empty());
    assert!(keep(home, "../x", "m1", &[json!({"data":png})]).is_empty());
}

#[test]
fn prune_enforces_byte_and_file_limits_and_cleans_empty_dirs() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let a1 = home.join("pictures").join("agent-1");
    let a2 = home.join("pictures").join("agent-2");
    fs::create_dir_all(&a1).unwrap();
    fs::create_dir_all(&a2).unwrap();

    let p1 = a1.join("m1-0.png");
    let p2 = a2.join("m2-0.png");
    let p3 = a2.join("m3-0.png");
    fs::write(&p1, vec![1u8; 100]).unwrap();
    fs::write(&p2, vec![2u8; 200]).unwrap();
    fs::write(&p3, vec![3u8; 150]).unwrap();
    set_mtime_secs_ago(&p1, 300);
    set_mtime_secs_ago(&p2, 200);
    set_mtime_secs_ago(&p3, 100);

    assert_eq!(prune(home, 500, 10), 0);
    assert!(p1.exists() && p2.exists() && p3.exists());

    assert_eq!(prune(home, 360, 10), 1);
    assert!(!p1.exists());
    assert!(!a1.exists());
    assert!(p2.exists() && p3.exists());

    assert_eq!(prune(home, 10_000, 1), 1);
    assert!(!p2.exists());
    assert!(a2.exists());
    assert!(p3.exists());

    assert_eq!(prune(home, 10_000, 0), 1);
    assert!(!p3.exists());
    assert!(!a2.exists());
}

#[test]
fn legacy_kept_resolves_id_text_see_redirect_and_ignores_isolated_dirs() {
    let root = tempfile::tempdir().unwrap();
    let service_home = root.path().join("service");
    let space_home = root.path().join("spaces").join("work");
    let isolated_home = root.path().join("random-home");
    let legacy_dir = root.path().join("sent-pictures");
    fs::create_dir_all(&service_home).unwrap();
    fs::create_dir_all(&space_home).unwrap();
    fs::create_dir_all(&isolated_home).unwrap();
    fs::create_dir_all(&legacy_dir).unwrap();

    let id_pic = "data:image/png;base64,AAAA";
    let text_pic = "data:image/jpeg;base64,BBBB";
    let see_pic = "data:image/webp;base64,CCCC";
    fs::write(
        legacy_dir.join("msg-123.json"),
        serde_json::to_vec(&json!([
            id_pic,
            "not-a-data-url",
            "data:text/plain;base64,XX"
        ]))
        .unwrap(),
    )
    .unwrap();
    let direct_text_key = text_key("  direct prompt  ");
    fs::write(
        legacy_dir.join(format!("{direct_text_key}.json")),
        serde_json::to_vec(&json!([text_pic])).unwrap(),
    )
    .unwrap();
    fs::write(
        legacy_dir.join("older-id.json"),
        serde_json::to_vec(&json!([id_pic])).unwrap(),
    )
    .unwrap();
    fs::write(
        legacy_dir.join("latest-id.json"),
        serde_json::to_vec(&json!([see_pic])).unwrap(),
    )
    .unwrap();
    let redirect_key = text_key("shared words");
    fs::write(
        legacy_dir.join(format!("{redirect_key}.json")),
        serde_json::to_vec(&json!({"see": ["older-id", "latest-id"]})).unwrap(),
    )
    .unwrap();

    let by_id = legacy_kept(&service_home, "msg-123!", "");
    assert_eq!(
        by_id,
        vec![json!({"mimeType": "image/png", "data": "AAAA"})]
    );

    let by_text = legacy_kept(&service_home, "missing", "direct prompt");
    assert_eq!(
        by_text,
        vec![json!({"mimeType": "image/jpeg", "data": "BBBB"})]
    );

    let by_redirect = legacy_kept(&space_home, "", "  shared words\n");
    assert_eq!(
        by_redirect,
        vec![json!({"mimeType": "image/webp", "data": "CCCC"})]
    );

    assert!(legacy_kept(&service_home, "", "   ").is_empty());
    assert!(legacy_kept(&isolated_home, "msg-123", "direct prompt").is_empty());

    let custom_inside = Path::new("/custom/data/main");
    assert_eq!(
        legacy_sent_dir_with_env(&isolated_home, Some(Path::new("/custom/data"))),
        None
    );
    assert_eq!(
        legacy_sent_dir_with_env(custom_inside, Some(Path::new("/custom/data"))),
        Some(PathBuf::from("/custom/data/sent-pictures"))
    );
    assert_eq!(
        legacy_sent_dir_with_env(&service_home, Some(Path::new("/custom/data"))),
        Some(legacy_dir.clone())
    );
    assert_eq!(
        legacy_sent_dir_with_env(&isolated_home, Some(Path::new(""))),
        None
    );
    assert!(!is_primary_legacy_owner_with_env(
        &isolated_home,
        Some(Path::new("/custom/data"))
    ));
    assert!(is_primary_legacy_owner_with_env(
        custom_inside,
        Some(Path::new("/custom/data"))
    ));
    assert!(is_primary_legacy_owner_with_env(&service_home, None));
    assert!(!is_primary_legacy_owner_with_env(&space_home, None));
    assert!(!is_primary_legacy_owner_with_env(
        &space_home,
        Some(Path::new("/custom/data"))
    ));
    assert!(!is_primary_legacy_owner_with_env(&isolated_home, None));
}

#[test]
fn text_key_matches_fnv1a_64() {
    assert_eq!(text_key(""), "t-cbf29ce484222325");
    assert_eq!(text_key("hello"), "t-a430d84680aabd0b");
    assert_eq!(text_key("  hello \n "), "t-a430d84680aabd0b");
    assert_eq!(id_key("a_b/c-123!"), "abc-123");
    assert_eq!(id_key(&"a".repeat(120)).len(), 80);
}

#[test]
fn storage_and_clear_respect_primary_legacy_ownership() {
    let root = tempfile::tempdir().unwrap();
    let service_home = root.path().join("service");
    let space_home = root.path().join("spaces").join("secondary");
    let legacy_dir = root.path().join("sent-pictures");
    fs::create_dir_all(&service_home).unwrap();
    fs::create_dir_all(&space_home).unwrap();
    fs::create_dir_all(&legacy_dir).unwrap();

    let raw = base64::engine::general_purpose::STANDARD.encode([1u8; 12]);
    assert_eq!(
        keep(
            &service_home,
            "a1",
            "m1",
            &[json!({"data": raw, "mimeType": "image/png"})],
        )
        .len(),
        1
    );
    assert_eq!(
        keep(
            &space_home,
            "a2",
            "m2",
            &[json!({"data": raw, "mimeType": "image/png"})],
        )
        .len(),
        1
    );
    fs::write(
        legacy_dir.join("old.json"),
        b"[\"data:image/png;base64,AA\"]",
    )
    .unwrap();
    let legacy_size = fs::metadata(legacy_dir.join("old.json")).unwrap().len();

    assert_eq!(storage(&space_home), (1, 12));
    assert_eq!(storage(&service_home), (2, 12 + legacy_size));

    clear(&space_home).unwrap();
    assert_eq!(storage(&space_home), (0, 0));
    assert!(legacy_dir.exists());

    clear(&service_home).unwrap();
    assert_eq!(storage(&service_home), (0, 0));
    assert!(!legacy_dir.exists());
    clear(&service_home).unwrap();
}

#[test]
fn find_across_agents_prioritizes_preferred_and_to_data_urls_formats() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let first = base64::engine::general_purpose::STANDARD.encode(b"first");
    let second = base64::engine::general_purpose::STANDARD.encode(b"second");
    keep(
        home,
        "a1",
        "m1",
        &[json!({"data": first, "mimeType": "image/png"})],
    );
    keep(
        home,
        "a2",
        "m1",
        &[json!({"data": second, "mimeType": "image/jpeg"})],
    );

    let preferred = vec!["a2".to_owned()];
    let all = vec!["a1".to_owned(), "a2".to_owned()];
    let found = find_across_agents(home, &preferred, &all, "m1");
    assert_eq!(
        to_data_urls(&found),
        vec![format!("data:image/jpeg;base64,{second}")]
    );

    let fallback = find_across_agents(home, &[], &all, "m1");
    assert_eq!(
        to_data_urls(&fallback),
        vec![format!("data:image/png;base64,{first}")]
    );
    assert!(find_across_agents(home, &preferred, &all, "../bad").is_empty());
}
