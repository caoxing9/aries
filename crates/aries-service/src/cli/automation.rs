use crate::{Error, client::request};
use serde_json::json;
use std::{env, path::Path};

pub(super) async fn automation(home: &Path, action: &str, args: &[String]) -> Result<(), Error> {
    let mut words = Vec::new();
    let mut event = json!({"vars":{}});
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match (action, arg.as_str()) {
            (_, "--home") => {
                rest.next();
            }
            ("trigger", "--id") => event["id"] = json!(rest.next().ok_or("--id needs a value")?),
            ("trigger", "--var") => {
                let (name, value) = rest
                    .next()
                    .and_then(|pair| pair.split_once('='))
                    .ok_or("--var needs name=value")?;
                event["vars"][name] = json!(value);
            }
            _ => words.push(arg.as_str()),
        }
    }
    if action == "trigger" {
        let [automation] = words.as_slice() else {
            return Err(
                "Usage: aries trigger AUTOMATION [--id EVENT_ID] [--var name=value]...".into(),
            );
        };
        let answer = request(
            home,
            json!({"type":"automation/trigger","automation":automation,"event":event}),
        )
        .await?;
        if answer["duplicate"] == true {
            println!("Already had this event");
        } else {
            println!(
                "Started run {}",
                answer["runId"].as_str().unwrap_or_default()
            );
        }
        return Ok(());
    }
    let token = env::var("ARIES_RUN_TOKEN")
        .map_err(|_| "This is not an automation's run: there is nobody to answer")?;
    let text = words.join(" ");
    if text.trim().is_empty() {
        return Err(format!(
            "Usage: aries {action} {}",
            if action == "react" { "NAME" } else { "TEXT" }
        )
        .into());
    }
    let answer = request(
        home,
        json!({"type":"automation/act","token":token,"action":action,"text":text}),
    )
    .await?;
    if answer["delivered"] == true {
        println!("Sent");
    } else if let Some(why) = answer["waiting"].as_str() {
        println!("Kept, and sent by itself later: do not send it again ({why})");
    } else {
        println!("Noted on the run: this automation has no reply script to send it with");
    }
    Ok(())
}
