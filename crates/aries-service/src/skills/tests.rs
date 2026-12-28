use super::*;
use std::os::unix::fs::symlink;

fn skill(dir: &Path, about: &str) {
    fs::create_dir_all(dir).unwrap();
    fs::write(
        dir.join("SKILL.md"),
        format!("---\nname: x\ndescription: {about}\n---\nBody\n"),
    )
    .unwrap();
}

fn ask(user: &Path, home: &Path, kind: &str, fields: Value) -> Value {
    let mut request = fields;
    request["type"] = json!(kind);
    handle_in(user, home, &request).unwrap()["message"]["payload"].clone()
}

fn find<'a>(list: &'a Value, name: &str) -> &'a Value {
    list["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["name"] == name)
        .unwrap()
}

#[test]
fn a_skill_is_said_to_be_where_it_is_and_who_has_it() {
    let user = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let u = user.path();
    skill(&u.join(".claude/skills/teable-prod-query"), "Query prod");
    skill(&u.join(".codex/skills/hatch-pet"), "Pets");
    fs::create_dir_all(u.join(".claude/skills/synced/uuid")).unwrap();
    fs::create_dir_all(u.join(".codex/skills/.system/x")).unwrap();
    let list = ask(u, home.path(), "skills/list", json!({}));
    let names: Vec<_> = list["skills"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["name"].clone())
        .collect();
    assert_eq!(
        names,
        vec![json!("hatch-pet"), json!("teable-prod-query")],
        "only folders with a SKILL.md"
    );
    let teable = find(&list, "teable-prod-query");
    assert_eq!(teable["description"], "Query prod");
    assert!(teable["updated"].as_u64().is_some());
    assert_eq!(teable["global"], false);
    assert_eq!(teable["agents"]["claude"], true);
    assert_eq!(teable["agents"]["grok"], true, "Grok reads Claude's");
    assert_eq!(teable["agents"]["codex"], false);
    assert_eq!(find(&list, "hatch-pet")["agents"]["codex"], true);
    assert_eq!(
        teable["copies"][0]["shown"],
        "~/.claude/skills/teable-prod-query"
    );
}

#[test]
fn a_shared_skill_moves_to_the_global_place_and_every_agent_has_it() {
    let user = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let u = user.path();
    fs::create_dir_all(u.join(".gemini/config")).unwrap();
    let mine = u.join(".claude/skills/teable-prod-query");
    skill(&mine, "Query prod");
    fs::write(mine.join("query.sh"), "echo hi").unwrap();
    // The same again in Codex's, and an older one in Antigravity's.
    skill(&u.join(".codex/skills/teable-prod-query"), "Query prod");
    fs::write(
        u.join(".codex/skills/teable-prod-query/query.sh"),
        "echo hi",
    )
    .unwrap();
    skill(&u.join(".gemini/config/skills/teable-prod-query"), "Old");
    let list = ask(u, home.path(), "skills/list", json!({}));
    let before = find(&list, "teable-prod-query");
    assert_eq!(before["versions"], 2, "two the same, one other");

    let list = ask(
        u,
        home.path(),
        "skills/share",
        json!({"name":"teable-prod-query","path":mine}),
    );
    let after = find(&list, "teable-prod-query");
    assert_eq!(after["global"], true);
    for agent in AGENTS {
        assert_eq!(after["agents"][agent], true, "{agent}");
    }
    assert_eq!(after["versions"], 1);
    let global = u.join(".agents/skills/teable-prod-query");
    assert!(
        global.join("query.sh").is_file()
            && !global.symlink_metadata().unwrap().file_type().is_symlink()
    );
    assert_eq!(
        fs::read_link(&mine).unwrap(),
        global,
        "a link left where it was"
    );
    assert_eq!(
        fs::read_link(u.join(".gemini/config/skills/teable-prod-query")).unwrap(),
        global,
        "Antigravity's, linked"
    );
    // Codex reads the global place: its copy is aside, not linked.
    assert!(
        u.join(".codex/skills/teable-prod-query")
            .symlink_metadata()
            .is_err()
    );
    let aside: Vec<_> = fs::read_dir(home.path().join("skills-backup"))
        .unwrap()
        .flatten()
        .collect();
    assert_eq!(aside.len(), 1);
    let kept = aside[0].path();
    assert_eq!(
        description(&kept.join("antigravity/teable-prod-query")),
        "Old",
        "the other version is kept aside"
    );
    assert!(kept.join("codex/teable-prod-query/query.sh").is_file());
}

#[test]
fn global_skills_are_linked_where_nothing_of_their_name_is() {
    let user = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let u = user.path();
    fs::create_dir_all(u.join(".claude")).unwrap();
    skill(&u.join(".agents/skills/apple-design"), "Design");
    skill(&u.join(".agents/skills/glasser"), "Data");
    skill(&u.join(".claude/skills/glasser"), "Claude's own glasser");
    let list = ask(u, home.path(), "skills/list", json!({}));
    assert_eq!(
        fs::read_link(u.join(".claude/skills/apple-design")).unwrap(),
        u.join(".agents/skills/apple-design")
    );
    assert_eq!(
        description(&u.join(".claude/skills/glasser")),
        "Claude's own glasser",
        "what is Claude's own is never replaced unasked"
    );
    assert_eq!(find(&list, "glasser")["versions"], 2);
    assert!(
        u.join(".gemini/config/skills").symlink_metadata().is_err(),
        "no Antigravity, no folder made for it"
    );
    // Gone from the global place: its link goes too.
    fs::remove_dir_all(u.join(".agents/skills/apple-design")).unwrap();
    sync(u, home.path());
    assert!(
        u.join(".claude/skills/apple-design")
            .symlink_metadata()
            .is_err()
    );
}

#[test]
fn a_skill_kept_by_something_else_is_linked_to_not_moved() {
    let user = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let u = user.path();
    let elsewhere = u.join(".local/share/ego/ego-skills");
    skill(&elsewhere, "Browser");
    fs::create_dir_all(u.join(".claude/skills")).unwrap();
    symlink(&elsewhere, u.join(".claude/skills/ego-browser")).unwrap();
    ask(
        u,
        home.path(),
        "skills/share",
        json!({"name":"ego-browser","path":u.join(".claude/skills/ego-browser")}),
    );
    assert_eq!(
        fs::read_link(u.join(".agents/skills/ego-browser")).unwrap(),
        elsewhere.canonicalize().unwrap()
    );
    assert_eq!(
        fs::read_link(u.join(".claude/skills/ego-browser")).unwrap(),
        elsewhere
    );
    assert!(elsewhere.join("SKILL.md").is_file());
    // Shared from Codex's: Codex reads the global place, no link left.
    skill(&u.join(".codex/skills/hatch-pet"), "Pets");
    ask(
        u,
        home.path(),
        "skills/share",
        json!({"name":"hatch-pet","path":u.join(".codex/skills/hatch-pet")}),
    );
    assert!(u.join(".agents/skills/hatch-pet/SKILL.md").is_file());
    assert!(
        u.join(".codex/skills/hatch-pet")
            .symlink_metadata()
            .is_err()
    );
    let bad = handle_in(
        u,
        home.path(),
        &json!({"type":"skills/share","name":"ego-browser","path":"/etc"}),
    );
    assert!(bad.is_err(), "only a copy that was listed");
}

#[test]
fn a_skill_magpie_keeps_is_said_to_be_and_left_to_it() {
    let user = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let (user, home) = (user.path(), home.path());
    let kept = user.join(".config/magpie/library/skills/draw");
    skill(&kept, "Draw diagrams");
    fs::write(
        user.join(".config/magpie/library.json"),
        r#"{"applied":{}}"#,
    )
    .unwrap();
    fs::create_dir_all(user.join(".claude/skills")).unwrap();
    symlink(&kept, user.join(".claude/skills/draw")).unwrap();
    skill(&user.join(".codex/skills/notes"), "Keep notes");
    let list = ask(user, home, "skills/list", json!({}));
    assert_eq!(find(&list, "draw")["magpie"], true);
    assert_eq!(find(&list, "notes")["magpie"], false);
    let mut request = json!({"type":"skills/remove","names":["draw"]});
    assert!(handle_in(user, home, &request).is_err());
    request = json!({"type":"skills/share","name":"draw","path":user.join(".claude/skills/draw")});
    assert!(handle_in(user, home, &request).is_err());
    assert!(kept.join("SKILL.md").is_file() && user.join(".claude/skills/draw").exists());
}

#[test]
fn the_agents_folders_are_left_alone_till_skills_are_looked_at_here() {
    let home = tempfile::tempdir().unwrap();
    // Not looked at: nothing done, whatever HOME is.
    for_session(home.path(), "claude", &json!({}));
    assert!(!home.path().join(IN_USE).exists());
    let user = tempfile::tempdir().unwrap();
    ask(user.path(), home.path(), "skills/list", json!({}));
    assert!(home.path().join(IN_USE).is_file());
}

#[test]
fn a_removed_skill_is_moved_aside_and_its_links_go() {
    let user = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let u = user.path();
    fs::create_dir_all(u.join(".claude")).unwrap();
    skill(&u.join(".agents/skills/old"), "Old");
    skill(&u.join(".codex/skills/old"), "Old in Codex");
    let elsewhere = u.join("kept-by-a-tool");
    skill(&elsewhere, "Tool's");
    symlink(&elsewhere, u.join(".agents/skills/tools")).unwrap();
    ask(u, home.path(), "skills/list", json!({}));
    assert!(u.join(".claude/skills/old").symlink_metadata().is_ok());
    let list = ask(
        u,
        home.path(),
        "skills/remove",
        json!({"names":["old","tools"]}),
    );
    assert!(list["skills"].as_array().unwrap().is_empty());
    for gone in [
        ".agents/skills/old",
        ".claude/skills/old",
        ".codex/skills/old",
        ".agents/skills/tools",
    ] {
        assert!(u.join(gone).symlink_metadata().is_err(), "{gone}");
    }
    assert!(
        elsewhere.join("SKILL.md").is_file(),
        "what a tool keeps is only unlinked"
    );
    let backup = PathBuf::from(list["backup"].as_str().unwrap());
    assert_eq!(description(&backup.join("agents/old")), "Old");
    assert_eq!(description(&backup.join("codex/old")), "Old in Codex");
}

#[test]
fn a_new_skill_starts_global_with_its_description() {
    let user = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let u = user.path();
    let made = ask(
        u,
        home.path(),
        "skills/create",
        json!({"name":"deploy-notes","description":"Writes release notes: \"short\"\nand plain"}),
    );
    let file = PathBuf::from(made["file"].as_str().unwrap());
    assert_eq!(file, u.join(".agents/skills/deploy-notes/SKILL.md"));
    assert_eq!(find(&made, "deploy-notes")["global"], true);
    assert!(
        fs::read_to_string(&file)
            .unwrap()
            .contains("name: deploy-notes")
    );
    for (name, about) in [("Deploy", "x"), ("deploy-notes", "x"), ("ok-name", " ")] {
        let bad = handle_in(
            u,
            home.path(),
            &json!({"type":"skills/create","name":name,"description":about}),
        );
        assert!(bad.is_err(), "{name}");
    }
}

#[test]
fn several_are_shared_at_once_and_one_that_cannot_be_is_said() {
    let user = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let u = user.path();
    skill(&u.join(".claude/skills/a"), "A");
    skill(&u.join(".codex/skills/b"), "B");
    let list = ask(
        u,
        home.path(),
        "skills/share",
        json!({"items":[
            {"name":"a","path":u.join(".claude/skills/a")},
            {"name":"b","path":u.join(".codex/skills/b")},
            {"name":"c","path":"/nowhere"}]}),
    );
    assert_eq!(find(&list, "a")["global"], true);
    assert_eq!(find(&list, "b")["global"], true);
    assert_eq!(list["failed"][0]["name"], "c");
}

#[test]
fn a_source_is_read_as_github_or_as_git() {
    assert_eq!(
        git_source("vercel-labs/agent-skills"),
        (
            "https://github.com/vercel-labs/agent-skills.git".into(),
            None,
            None
        )
    );
    assert_eq!(
        git_source("anthropics/skills/skills/pdf"),
        (
            "https://github.com/anthropics/skills.git".into(),
            None,
            Some("skills/pdf".into())
        )
    );
    assert_eq!(
        git_source("https://github.com/anthropics/skills/tree/main/skills/pdf/"),
        (
            "https://github.com/anthropics/skills.git".into(),
            Some("main".into()),
            Some("skills/pdf".into())
        )
    );
    assert_eq!(
        git_source("git@github.com:me/mine.git"),
        ("git@github.com:me/mine.git".into(), None, None)
    );
}

#[test]
fn skills_are_found_in_a_folder_or_a_repository_and_installed_global() {
    let user = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let u = user.path();
    // A repository with skills under `skills/` and `.claude/skills/`.
    let repo = tempfile::tempdir().unwrap();
    let r = repo.path();
    skill(&r.join("skills/pdf"), "PDFs");
    fs::write(r.join("skills/pdf/fill.py"), "print(1)").unwrap();
    skill(&r.join(".claude/skills/review"), "Review");
    fs::create_dir_all(r.join("node_modules/x")).unwrap();
    skill(&r.join("node_modules/x/nope"), "Not this");
    let git = |args: &[&str]| {
        assert!(
            std::process::Command::new("git")
                .args(args)
                .current_dir(r)
                .output()
                .unwrap()
                .status
                .success()
        );
    };
    git(&["init", "-q", "-b", "main"]);
    git(&["add", "-A"]);
    git(&[
        "-c",
        "user.email=t@t",
        "-c",
        "user.name=t",
        "commit",
        "-qm",
        "skills",
    ]);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let scanned = runtime
        .block_on(scan(u, home.path(), &format!("file://{}", r.display())))
        .unwrap();
    let names: Vec<_> = scanned["skills"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["name"].clone())
        .collect();
    assert_eq!(names, vec![json!("review"), json!("pdf")]);
    let paths: Vec<Value> = scanned["skills"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["path"].clone())
        .collect();
    let done = ask(
        u,
        home.path(),
        "skills/install",
        json!({"paths":[paths[1]]}),
    );
    assert_eq!(done["added"], json!(["pdf"]));
    assert!(u.join(".agents/skills/pdf/fill.py").is_file());
    assert!(
        !home.path().join("skills-incoming").exists(),
        "what was fetched is cleared"
    );
    // A folder of this Mac; a skill there already is said to be.
    let local = runtime
        .block_on(scan(u, home.path(), r.join("skills").to_str().unwrap()))
        .unwrap();
    assert_eq!(local["skills"][0]["there"], true);
    assert!(
        runtime
            .block_on(scan(u, home.path(), "/nowhere/at/all"))
            .is_err()
    );
}

#[test]
fn a_skill_is_turned_off_for_an_agent_and_stays_so() {
    let user = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let (u, h) = (user.path(), home.path());
    for agent in [".claude", ".codex", ".gemini/config"] {
        fs::create_dir_all(u.join(agent)).unwrap();
    }
    skill(&u.join(".agents/skills/chronicle"), "Screen");
    ask(u, h, "skills/list", json!({}));
    assert!(u.join(".claude/skills/chronicle").exists());
    let turn = |agent: &str, on: bool| {
        ask(
            u,
            h,
            "skills/agents",
            json!({"name":"chronicle","agent":agent,"on":on}),
        )
    };
    let list = turn("claude", false);
    assert!(
        u.join(".claude/skills/chronicle")
            .symlink_metadata()
            .is_err()
    );
    assert_eq!(find(&list, "chronicle")["off"], json!(["claude"]));
    assert_eq!(find(&list, "chronicle")["global"], true);
    // Not linked again; Grok reads the global place.
    let list = ask(u, h, "skills/list", json!({}));
    assert!(
        u.join(".claude/skills/chronicle")
            .symlink_metadata()
            .is_err()
    );
    assert_eq!(find(&list, "chronicle")["agents"]["claude"], false);
    assert_eq!(find(&list, "chronicle")["agents"]["grok"], true);
    // Gemini reads only where Antigravity does too.
    let bad = handle_in(
        u,
        h,
        &json!({"type":"skills/agents","name":"chronicle","agent":"antigravity","on":false}),
    );
    assert!(bad.is_err());

    // Codex's alone: out of the global place, which the others read.
    turn("grok", false);
    turn("gemini", false);
    let list = turn("antigravity", false);
    let only = find(&list, "chronicle");
    for agent in AGENTS {
        assert_eq!(only["agents"][agent], agent == "codex", "{agent}");
    }
    assert_eq!(only["global"], false);
    let kept = u.join(".codex/skills/chronicle");
    assert!(
        kept.join("SKILL.md").is_file()
            && !kept.symlink_metadata().unwrap().file_type().is_symlink()
    );
    for gone in [
        ".agents/skills/chronicle",
        ".claude/skills/chronicle",
        ".gemini/skills/chronicle",
        ".gemini/config/skills/chronicle",
    ] {
        assert!(u.join(gone).symlink_metadata().is_err(), "{gone}");
    }
    ask(u, h, "skills/list", json!({}));
    assert!(
        u.join(".claude/skills/chronicle")
            .symlink_metadata()
            .is_err()
    );

    // Claude again: a link to Codex's.
    let list = turn("claude", true);
    assert_eq!(
        fs::read_link(u.join(".claude/skills/chronicle")).unwrap(),
        kept
    );
    assert_eq!(
        find(&list, "chronicle")["agents"]["grok"],
        true,
        "Grok reads Claude's"
    );
    // Grok alone off, Claude on: they read one place.
    let bad = handle_in(
        u,
        h,
        &json!({"type":"skills/agents","name":"chronicle","agent":"grok","on":false}),
    );
    assert!(bad.is_err());
    // Every agent again: Gemini brings Antigravity; shared, nothing remembered.
    let list = turn("gemini", true);
    let all = find(&list, "chronicle");
    assert_eq!(all["global"], true);
    assert!(all.get("off").is_none());
    assert!(u.join(".agents/skills/chronicle/SKILL.md").is_file());
    assert!(
        u.join(".codex/skills/chronicle")
            .symlink_metadata()
            .is_err()
    );
    assert!(u.join(".gemini/config/skills/chronicle").exists());
    assert!(
        fs::read_dir(h.join("skills-backup")).is_err(),
        "nothing moved aside"
    );
}

#[test]
fn each_agent_is_said_to_take_the_copy_it_does() {
    let user = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let (u, h) = (user.path(), home.path());
    skill(&u.join(".agents/skills/x"), "Global");
    skill(&u.join(".codex/skills/x"), "Codex's");
    skill(&u.join(".grok/skills/x"), "Grok's");
    skill(&u.join(".claude/skills/x"), "Claude's");
    let list = ask(u, h, "skills/list", json!({}));
    let x = find(&list, "x");
    let place_of = |agent: &str| -> Vec<String> {
        x["uses"][agent]
            .as_array()
            .unwrap()
            .iter()
            .map(|at| {
                x["copies"][at.as_u64().unwrap() as usize]["place"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect()
    };
    assert_eq!(place_of("claude"), ["claude"]);
    assert_eq!(place_of("codex"), ["agents", "codex"], "Codex takes both");
    assert_eq!(place_of("gemini"), ["agents"]);
    assert_eq!(place_of("grok"), ["grok"]);
    assert_eq!(place_of("antigravity"), ["agents"]);
}

#[test]
fn one_version_is_kept_and_the_others_aside_with_links_where_wanted() {
    let user = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let (u, h) = (user.path(), home.path());
    fs::create_dir_all(u.join(".claude")).unwrap();
    skill(&u.join(".agents/skills/x"), "Global");
    let mine = u.join(".claude/skills/x");
    skill(&mine, "Claude's own");
    skill(&u.join(".codex/skills/x"), "Codex's");
    let list = ask(u, h, "skills/keep", json!({"name":"x","path":mine}));
    let x = find(&list, "x");
    assert_eq!(x["versions"], 1);
    for agent in AGENTS {
        assert_eq!(x["agents"][agent], true, "{agent}");
    }
    // The global place, read by four, links to the one kept; Codex reads it there.
    assert_eq!(fs::read_link(u.join(".agents/skills/x")).unwrap(), mine);
    assert!(u.join(".codex/skills/x").symlink_metadata().is_err());
    assert_eq!(description(&mine), "Claude's own");
    let aside = fs::read_dir(h.join("skills-backup"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert_eq!(description(&aside.join("agents/x")), "Global");
    assert_eq!(description(&aside.join("codex/x")), "Codex's");
}

#[test]
fn broken_links_and_bad_skills_are_said_and_links_cleaned() {
    let user = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let (u, h) = (user.path(), home.path());
    fs::create_dir_all(u.join(".codex/skills")).unwrap();
    symlink(u.join("gone"), u.join(".codex/skills/gone")).unwrap();
    let odd = u.join(".codex/skills/odd");
    fs::create_dir_all(&odd).unwrap();
    fs::write(odd.join("SKILL.md"), "---\nname: other\n---\nBody\n").unwrap();
    let list = ask(u, h, "skills/list", json!({}));
    assert_eq!(list["broken"].as_array().unwrap().len(), 1);
    assert_eq!(
        find(&list, "odd")["copies"][0]["problems"],
        json!(["no-description", "name-differs"])
    );
    let list = ask(u, h, "skills/clean-links", json!({}));
    assert!(list["broken"].as_array().unwrap().is_empty());
    assert!(u.join(".codex/skills/gone").symlink_metadata().is_err());
}

#[test]
fn old_backups_are_told_and_cleared() {
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    let old = h.join("skills-backup/2020-01-01-000000/agents/x");
    skill(&old, "Old");
    let recent = backup(h).join("agents/y");
    skill(&recent, "New");
    let user = tempfile::tempdir().unwrap();
    let list = ask(user.path(), h, "skills/backups", json!({}));
    assert_eq!(list["backups"].as_array().unwrap().len(), 2);
    assert!(list["size"].as_u64().unwrap() > 0);
    let list = ask(
        user.path(),
        h,
        "skills/backups/clear",
        json!({"olderThanDays":30}),
    );
    assert_eq!(list["cleared"], 1);
    assert!(!old.exists() && recent.exists());
}

#[test]
fn a_folded_description_is_read_whole() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("SKILL.md"),
        "---\nname: a\ndescription: >\n  Reads prod.\n  Read-only.\nother: x\n---\n",
    )
    .unwrap();
    assert_eq!(description(dir.path()), "Reads prod. Read-only.");
}
