use super::{ABOUT, Settings, install, pack, unpack};
use crate::plugin::{AUTOMATION, INTEGRATION, PLUGIN};
use base64::Engine;
use serde_json::{Value, json};
use std::{fs, path::Path};

fn put(dir: &Path, inside: &str, words: &str) {
    let file = dir.join(inside);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, words).unwrap();
}

/// A home with an integration (`chat`, an app's id and secret set
/// here) and a plugin that counts on it, each a folder of its own.
fn home() -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    let chat = home.path().join("plugins/chat");
    put(
        &chat,
        INTEGRATION,
        r#"{"id":"chat","name":"Chat","use":"./say",
            "params":[{"name":"app_id","label":"App ID"},{"name":"app_secret","label":"App Secret","secret":true},{"name":"unset","optional":true}]}"#,
    );
    put(&chat, "say", "#!/bin/sh\necho said\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(chat.join("say"), fs::Permissions::from_mode(0o755)).unwrap();
    }
    // What is git's, and what one person keeps, stay behind.
    put(&chat, ".git/config", "[core]\n");
    put(
        home.path(),
        "plugin-data/chat/params.json",
        r#"{"app_id":"cli_1","app_secret":"s3cret","stray":"x"}"#,
    );
    put(home.path(), "plugin-data/chat/token", "mine alone");
    let watch = home.path().join("plugins/watch");
    put(
        &watch,
        PLUGIN,
        r#"{"id":"watch","name":"Watch","version":"1.2.0","requires":["chat"],"params":[{"name":"people"}]}"#,
    );
    put(
        &watch,
        &format!("automations/review/{AUTOMATION}"),
        r#"{"prompt":"Review {{url}}","params":[{"name":"approve","type":"switch"}]}"#,
    );
    put(
        &watch,
        "skills/pair-up/SKILL.md",
        "---\nname: pair-up\n---\n",
    );
    put(
        home.path(),
        "plugin-data/watch/params.json",
        r#"{"people":"ada=ada@x.io"}"#,
    );
    home
}

fn bytes(packed: &Value) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD
        .decode(packed["archive"].as_str().unwrap())
        .unwrap()
}

#[test]
fn a_plugin_goes_to_another_computer_as_one_file() {
    let here = home();
    let schedule = json!({"id":"s1","name":"Watch mine","prompt":"Review {{url}} well","plugin":"watch","template":"review",
        "options":{"approve":"yes"},"cadence":{"type":"cron","expression":"0 9 * * 1-5","timezone":"Asia/Singapore"},
        "target":{"type":"new-agent","config":{"cwd":"/home/me/project","model":"m"}},"status":"active"});
    let packed = pack(here.path(), "watch", Settings::All, Some(&schedule)).unwrap();
    assert_eq!(packed["fileName"], "watch.aries");
    // What it says of itself: both packages in it, and each setting
    // by name.
    let about = &packed["about"];
    assert_eq!(about["root"], "watch");
    assert_eq!(about["packages"].as_array().unwrap().len(), 2);
    assert!(
        about["packages"]
            .as_array()
            .unwrap()
            .iter()
            .all(|package| package["included"] == true)
    );
    let names: Vec<&str> = about["settings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|setting| setting["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["people", "app_id", "app_secret"]);
    assert!(!packed["about"].to_string().contains("s3cret"));
    assert_eq!(about["automation"]["name"], "Watch mine");

    // On a computer with neither.
    let there = tempfile::tempdir().unwrap();
    let read = unpack(there.path(), &bytes(&packed)).unwrap();
    let token = read["token"].as_str().unwrap();
    // Read, and nothing of it where it would run yet.
    assert_eq!(read["about"]["packages"][0]["here"], "no");
    assert_eq!(read["about"]["packages"][0]["name"], "Watch");
    assert_eq!(read["about"]["settings"][2]["secret"], true);
    assert_eq!(read["about"]["settings"][2]["label"], "App Secret");
    assert!(crate::plugin::list(there.path()).is_empty());
    assert!(!there.path().join("plugin-data").exists());

    let installed = install(there.path(), token).unwrap();
    assert_eq!(installed["root"], "watch");
    let all = crate::plugin::list(there.path());
    assert_eq!(all.len(), 2);
    let chat = all.iter().find(|package| package["id"] == "chat").unwrap();
    assert!(chat["error"].is_null(), "{chat}");
    assert_eq!(chat["source"], "file");
    let folder = there.path().join("plugins/chat");
    assert!(!folder.join(".git").exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |name: &str| {
            fs::metadata(folder.join(name))
                .unwrap()
                .permissions()
                .mode()
                & 0o777
        };
        assert_eq!(mode("say"), 0o755);
        assert_eq!(mode(INTEGRATION), 0o644);
    }
    assert!(
        there
            .path()
            .join("plugins/watch/skills/pair-up/SKILL.md")
            .is_file()
    );
    // The settings came, only what each asks for; what one person
    // keeps did not.
    let set = |id: &str| -> Value {
        serde_json::from_slice(
            &fs::read(
                there
                    .path()
                    .join("plugin-data")
                    .join(id)
                    .join("params.json"),
            )
            .unwrap(),
        )
        .unwrap()
    };
    assert_eq!(set("chat"), json!({"app_id":"cli_1","app_secret":"s3cret"}));
    assert_eq!(set("watch"), json!({"people":"ada=ada@x.io"}));
    assert!(!there.path().join("plugin-data/chat/token").exists());
    // The automation came as it was set up, without where it ran.
    let automation = &installed["automation"];
    assert_eq!(automation["prompt"], "Review {{url}} well");
    assert_eq!(automation["options"]["approve"], "yes");
    assert_eq!(
        automation["cadence"],
        json!({"type":"cron","expression":"0 9 * * 1-5"})
    );
    assert!(automation["target"].is_null() && automation["id"].is_null());
    // The folder it was read into is gone, and so is its token.
    assert!(install(there.path(), token).is_err());
    assert!(
        fs::read_dir(there.path().join("plugins"))
            .unwrap()
            .flatten()
            .all(|entry| !entry.file_name().to_str().unwrap().starts_with('.'))
    );

    // Taken in again over what is there: said so, and what was set
    // here since stays where the file says nothing.
    put(
        there.path(),
        "plugin-data/watch/params.json",
        r#"{"people":"bob=bob@x.io"}"#,
    );
    let plain = pack(here.path(), "watch", Settings::Plain, None).unwrap();
    assert!(
        !plain["about"]["settings"]
            .to_string()
            .contains("app_secret")
    );
    assert!(plain["about"]["automation"].is_null());
    let none = pack(here.path(), "watch", Settings::None, None).unwrap();
    assert_eq!(none["about"]["settings"], json!([]));
    let read = unpack(there.path(), &bytes(&none)).unwrap();
    assert_eq!(read["about"]["packages"][0]["here"], "installed");
    install(there.path(), read["token"].as_str().unwrap()).unwrap();
    assert_eq!(set("watch"), json!({"people":"bob=bob@x.io"}));
    assert_eq!(set("chat")["app_secret"], "s3cret");
}

#[test]
fn an_automation_goes_only_with_what_it_was_made_with() {
    let here = home();
    let other = json!({"id":"s2","name":"Other","plugin":"elsewhere"});
    assert!(pack(here.path(), "watch", Settings::All, Some(&other)).is_err());
    assert!(pack(here.path(), "nowhere", Settings::All, None).is_err());
}

/// A file made by hand, each entry a path, what it holds, and how
/// its header says what it is.
fn made(entries: &[(&str, &[u8], tar::EntryType)]) -> Vec<u8> {
    let mut archive = tar::Builder::new(flate2::write::GzEncoder::new(
        Vec::new(),
        flate2::Compression::default(),
    ));
    for (path, held, kind) in entries {
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(*kind);
        header.set_size(held.len() as u64);
        header.set_mode(0o644);
        // Written as it is: the library would refuse a path that
        // climbs, and a file from elsewhere need not have been made
        // by it.
        let name = &mut header.as_old_mut().name;
        name[..path.len()].copy_from_slice(path.as_bytes());
        if *kind == tar::EntryType::Symlink {
            header.set_link_name("/etc/passwd").unwrap();
        }
        header.set_cksum();
        archive.append(&header, *held).unwrap();
    }
    archive.into_inner().unwrap().finish().unwrap()
}

#[test]
fn a_file_that_reaches_outside_its_packages_is_refused_whole() {
    let about =
        br#"{"format":1,"root":"x","packages":[{"id":"x","kind":"plugin","included":true}]}"#;
    let manifest = br#"{"id":"x"}"#;
    let file = tar::EntryType::Regular;
    let refused = |entries: &[(&str, &[u8], tar::EntryType)]| {
        let home = tempfile::tempdir().unwrap();
        let outside = home.path().join("outside");
        fs::create_dir_all(home.path().join("service")).unwrap();
        let error = unpack(&home.path().join("service"), &made(entries)).unwrap_err();
        // Nothing of it is left, and nothing was written beside it.
        assert!(!outside.exists(), "{error}");
        assert!(
            fs::read_dir(home.path().join("service/plugins"))
                .unwrap()
                .next()
                .is_none(),
            "{error}"
        );
        assert!(!home.path().join("service/plugin-data").exists());
        error
    };
    // Up and out of the folder it is read into.
    refused(&[
        (ABOUT, about, file),
        ("packages/x/../../../../outside", b"x", file),
    ]);
    refused(&[(ABOUT, about, file), ("../outside", b"x", file)]);
    refused(&[(ABOUT, about, file), ("/tmp/aries-outside", b"x", file)]);
    // Beside the packages, or straight under them.
    refused(&[(ABOUT, about, file), ("plugins.json", b"{}", file)]);
    refused(&[(ABOUT, about, file), ("packages/x", b"x", file)]);
    refused(&[(ABOUT, about, file), ("packages/.hidden/a", b"x", file)]);
    // A link, and what is git's.
    refused(&[
        (ABOUT, about, file),
        ("packages/x/passwd", b"", tar::EntryType::Symlink),
    ]);
    refused(&[
        (ABOUT, about, file),
        ("packages/x/.git/config", b"[core]", file),
    ]);
    // No list of what is in it, one from a later format, and not a
    // file of this kind at all.
    refused(&[("packages/x/.aries-plugin/plugin.json", manifest, file)]);
    let error = refused(&[(ABOUT, br#"{"format":2}"#, file)]);
    assert!(error.contains("newer"), "{error}");
    let home = tempfile::tempdir().unwrap();
    assert!(unpack(home.path(), b"not a file of this kind").is_err());
    // A folder that is not the package its name says.
    refused(&[
        (ABOUT, about, file),
        (
            "packages/x/.aries-plugin/plugin.json",
            br#"{"id":"y"}"#,
            file,
        ),
    ]);
    // And one that is all it should be is read.
    let home = tempfile::tempdir().unwrap();
    let read = unpack(
        home.path(),
        &made(&[
            (ABOUT, about, file),
            ("packages/x/.aries-plugin/plugin.json", manifest, file),
        ]),
    )
    .unwrap();
    assert_eq!(read["about"]["packages"][0]["id"], "x");
}
