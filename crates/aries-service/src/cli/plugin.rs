use crate::{client::request, platform, plugin};
use base64::Engine;
use serde_json::{Value, json};
use std::{fs, path::Path};

fn said_of_a_file(about: &Value) {
    for package in about["packages"].as_array().into_iter().flatten() {
        println!(
            "{}\t{}\t{}\t{}",
            package["id"].as_str().unwrap_or_default(),
            package["kind"].as_str().unwrap_or_default(),
            package["name"].as_str().unwrap_or_default(),
            if package["included"] == true {
                "in the file"
            } else {
                "named only"
            }
        );
    }
    for setting in about["settings"].as_array().into_iter().flatten() {
        println!(
            "setting\t{}.{}{}",
            setting["package"].as_str().unwrap_or_default(),
            setting["name"].as_str().unwrap_or_default(),
            if setting["secret"] == true {
                " (secret)"
            } else {
                ""
            }
        );
    }
    if let Some(name) = about["automation"]["name"].as_str() {
        println!("automation\t{name}");
    }
}

pub(super) async fn plugins(home: &Path, args: &[String]) -> Result<(), crate::Error> {
    let words: Vec<&str> = {
        let mut words = Vec::new();
        let mut rest = args.iter();
        while let Some(arg) = rest.next() {
            if arg == "--home" {
                rest.next();
            } else {
                words.push(arg.as_str());
            }
        }
        words
    };
    if let ["setup", id, rest @ ..] = words.as_slice() {
        let found = plugin::find(home, id).ok_or("Unknown plugin")?;
        let setup = found["setup"]
            .as_str()
            .ok_or("There is nothing to set up here")?;
        let data = plugin::data(home, id);
        fs::create_dir_all(&data)?;
        let status = platform::sh_std(&format!("{setup} \"$@\""))
            .arg("aries-plugin")
            .args(rest)
            .current_dir(found["dir"].as_str().unwrap_or_default())
            .envs(plugin::environment(home, &found))
            .status()?;
        return if status.success() {
            Ok(())
        } else {
            Err(format!("Setup ended with {status}").into())
        };
    }
    if let ["pack", id, rest @ ..] = words.as_slice() {
        let settings = if rest.contains(&"--no-settings") {
            "none"
        } else if rest.contains(&"--no-secrets") {
            "plain"
        } else {
            "all"
        };
        let answer = request(
            home,
            json!({"type":"plugin/pack","pluginId":id,"settings":settings}),
        )
        .await?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(answer["archive"].as_str().unwrap_or_default())?;
        let file = rest
            .iter()
            .find(|word| !word.starts_with("--"))
            .map(|file| (*file).to_owned())
            .unwrap_or_else(|| {
                answer["fileName"]
                    .as_str()
                    .unwrap_or("plugin.aries")
                    .to_owned()
            });
        fs::write(&file, bytes)?;
        println!("Saved {file}");
        said_of_a_file(&answer["about"]);
        return Ok(());
    }
    if let ["add", file] = words.as_slice()
        && file.ends_with(".aries")
        && Path::new(file).is_file()
    {
        let read = request(
            home,
            json!({"type":"plugin/unpack","archive":base64::engine::general_purpose::STANDARD.encode(fs::read(file)?)}),
        )
        .await?;
        said_of_a_file(&read["about"]);
        let done = request(home, json!({"type":"plugin/install","token":read["token"]})).await?;
        println!(
            "Installed {}",
            read["about"]["name"].as_str().unwrap_or_default()
        );
        if let Some(name) = done["installed"]["automation"]["name"].as_str() {
            println!(
                "It came with the automation “{name}”: add the file in the app to have that opened, filled in"
            );
        }
        return Ok(());
    }
    let message = match words.as_slice() {
        ["list"] | [] => json!({"type":"plugin/list"}),
        ["add", source] => {
            let folder = Path::new(source);
            let source = match fs::canonicalize(folder) {
                Ok(path) if path.is_dir() => path.display().to_string(),
                _ => (*source).to_owned(),
            };
            json!({"type":"plugin/add","source":source})
        }
        ["update", id] => json!({"type":"plugin/update","pluginId":id}),
        ["export", id] => json!({"type":"plugin/export","pluginId":id}),
        ["import", config] => json!({"type":"plugin/import","config":config}),
        ["set", id, pairs @ ..] if !pairs.is_empty() => {
            let mut values = json!({});
            for pair in pairs {
                let (name, value) = pair
                    .split_once('=')
                    .ok_or("Usage: aries plugin set ID NAME=VALUE...")?;
                values[name] = json!(value);
            }
            json!({"type":"plugin/set","pluginId":id,"values":values})
        }
        ["remove", id] => json!({"type":"plugin/remove","pluginId":id}),
        ["restore", id] => json!({"type":"plugin/restore","pluginId":id}),
        ["on", id] => json!({"type":"plugin/enable","pluginId":id,"enabled":true}),
        ["off", id] => json!({"type":"plugin/enable","pluginId":id,"enabled":false}),
        _ => {
            return Err(
                "Usage: aries plugin list | add GIT_URL_OR_FOLDER | setup ID [ARGS] | set ID NAME=VALUE... | export ID | import SETTINGS | pack ID [--no-secrets | --no-settings] [FILE] | add FILE.aries | on ID | off ID | update ID | remove ID | restore ID"
                    .into(),
            );
        }
    };
    let answer = request(home, message).await?;
    if let Some(config) = answer["config"].as_str() {
        println!("{config}");
        return Ok(());
    }
    if words.first() == Some(&"import") {
        println!("Set");
        return Ok(());
    }
    if let Some(plugin) = answer["plugin"].as_object() {
        if words.first() == Some(&"set") {
            println!("Set");
            return Ok(());
        }
        println!(
            "Installed {} ({})",
            plugin["name"].as_str().unwrap_or_default(),
            plugin["id"].as_str().unwrap_or_default()
        );
        for param in plugin["params"].as_array().into_iter().flatten() {
            if param["filled"] != true {
                println!(
                    "Needs {}: aries plugin set {} {}=…",
                    param["label"].as_str().unwrap_or_default(),
                    plugin["id"].as_str().unwrap_or_default(),
                    param["name"].as_str().unwrap_or_default()
                );
            }
        }
        if plugin.get("setup").is_some_and(Value::is_string) {
            println!(
                "Set it up once: aries plugin setup {}",
                plugin["id"].as_str().unwrap_or_default()
            );
        }
        return Ok(());
    }
    for plugin in answer["plugins"].as_array().into_iter().flatten() {
        let note = plugin["error"]
            .as_str()
            .or(plugin["description"].as_str())
            .unwrap_or_default();
        println!(
            "{}\t{}\t{}\t{note}",
            plugin["id"].as_str().unwrap_or_default(),
            plugin["kind"].as_str().unwrap_or("unreadable"),
            plugin["name"].as_str().unwrap_or_default()
        );
    }
    Ok(())
}
