use super::Hosted;
use crate::peers::{Peer, Reached, is_folder_ask};
use serde_json::{Value, json};

fn entry(provider: &str, more: &Value) -> Value {
    let mut entry = json!({"provider":provider,"family":"claude","label":provider,"enabled":true,
        "status":"ready","signedIn":true,"models":[{"id":"m1","label":"M1"}]});
    for (key, value) in more.as_object().unwrap() {
        entry[key] = value.clone();
    }
    entry
}

fn mini(entries: Vec<Value>) -> Hosted {
    Hosted::new(Reached {
        peer: Peer {
            id: "h1".into(),
            name: "Mini".into(),
            trusted: true,
        },
        entries,
    })
}

#[test]
fn a_target_is_looked_up_only_on_the_named_computer() {
    let hosted = mini(vec![
        entry("claude", &json!({})),
        entry("claude-off", &json!({"status":"unavailable"})),
        entry("claude-mine", &json!({"allowAutoRoute":false})),
    ]);
    let to = |to: &str, agent: bool| hosted.resolve(Some("codex"), Some(to), None, agent);
    assert_eq!(to("claude:m1", true).unwrap().0, "claude");
    assert_eq!(hosted.resolve(None, None, None, true).unwrap().0, "claude");
    for (spec, why) in [
        ("codex", "Mini"),
        ("claude-off", "Mini"),
        ("claude:nope", "nope"),
        ("claude-mine", "allowAutoRoute=false"),
    ] {
        let error = to(spec, true).err().unwrap();
        assert!(error.contains(why), "{spec}: {error}");
    }
    assert_eq!(to("claude-mine", false).unwrap().0, "claude-mine");
}

#[test]
fn nothing_there_is_an_error_and_not_a_target_here() {
    let error = mini(vec![]).resolve(Some("claude"), None, None, true);
    let error = error.err().unwrap();
    assert!(error.contains("Mini"), "{error}");
}

#[test]
fn what_a_command_asks_of_the_folder_is_told_apart() {
    assert!(is_folder_ask(&json!({"id":"folder:c:1"})));
    assert!(!is_folder_ask(&json!({"id":"p1","folderAsk":{}})));
}
