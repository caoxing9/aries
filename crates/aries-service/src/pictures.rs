//! The pictures a message was sent with, kept here so that every client
//! can show them, not only the one that sent them: the timeline keeps a
//! message's words and the pictures' names (`images`), their bytes are
//! kept beside it (`<home>/pictures/<agent>/<message>-<n>.<ext>`) and
//! asked for when shown (`agent.pictures.request`).

use base64::Engine;
use serde_json::{Value, json};
use std::{fs, io, path::Path};

/// Ids that name files here: what the service and its clients make, not paths.
pub fn named(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

fn extension(mime: &str) -> &'static str {
    match mime {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/heic" => "heic",
        "image/heif" => "heif",
        _ => "png",
    }
}

fn mime(extension: &str) -> &'static str {
    match extension {
        "jpg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "heic" => "image/heic",
        "heif" => "image/heif",
        _ => "image/png",
    }
}

/// A picture's name as a message shows it: `[` `]` and line breaks
/// would read as where a picture stands in its words.
fn name_of(image: &Value, index: usize, extension: &str) -> String {
    let name = image["name"]
        .as_str()
        .unwrap_or_default()
        .replace(['[', ']', '\n', '\r'], " ")
        .trim()
        .to_owned();
    if name.is_empty() {
        format!("image-{}.{extension}", index + 1)
    } else {
        name
    }
}

/// Keeps the pictures (`{data, mimeType, name}`, base64) sent with
/// `message`; answers their names, in order. Not kept (a bad id, a
/// picture that is not base64): not named either.
pub fn keep(home: &Path, agent: &str, message: &str, images: &[Value]) -> Vec<String> {
    if images.is_empty() || !named(agent) || !named(message) {
        return Vec::new();
    }
    let dir = home.join("pictures").join(agent);
    if fs::create_dir_all(&dir).is_err() {
        return Vec::new();
    }
    let mut names = Vec::new();
    for image in images {
        let Some(bytes) = image["data"]
            .as_str()
            .and_then(|data| base64::engine::general_purpose::STANDARD.decode(data).ok())
        else {
            continue;
        };
        let extension = extension(image["mimeType"].as_str().unwrap_or_default());
        let index = names.len();
        if fs::write(dir.join(format!("{message}-{index}.{extension}")), bytes).is_ok() {
            names.push(name_of(image, index, extension));
        }
    }
    names
}

/// Deletes every picture kept of `agent`'s conversation.
pub fn remove(home: &Path, agent: &str) -> io::Result<()> {
    if !named(agent) {
        return Ok(());
    }
    match fs::remove_dir_all(home.join("pictures").join(agent)) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        done => done,
    }
}

/// The pictures kept of `message`, in order, as `{mimeType, data}`.
pub fn kept(home: &Path, agent: &str, message: &str) -> Vec<Value> {
    if !named(agent) || !named(message) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(home.join("pictures").join(agent)) else {
        return Vec::new();
    };
    let prefix = format!("{message}-");
    let mut found: Vec<(usize, String, std::path::PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let (index, extension) = name.strip_prefix(&prefix)?.split_once('.')?;
            Some((index.parse().ok()?, extension.to_owned(), entry.path()))
        })
        .collect();
    found.sort_by_key(|(index, ..)| *index);
    found
        .into_iter()
        .filter_map(|(_, extension, path)| {
            let bytes = fs::read(path).ok()?;
            Some(json!({
                "mimeType": mime(&extension),
                "data": base64::engine::general_purpose::STANDARD.encode(bytes),
            }))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kept_in_order_and_named() {
        let home = std::env::temp_dir().join(format!("aries-pictures-{}", crate::state::id()));
        let png = base64::engine::general_purpose::STANDARD.encode([1u8, 2, 3]);
        let jpg = base64::engine::general_purpose::STANDARD.encode([4u8, 5]);
        let names = keep(
            &home,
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
        let found = kept(&home, "a1", "m1");
        assert_eq!(found.len(), 2);
        assert_eq!(found[0]["mimeType"], "image/png");
        assert_eq!(found[0]["data"], png);
        assert_eq!(found[1]["mimeType"], "image/jpeg");
        assert!(kept(&home, "a1", "m2").is_empty());
        assert!(keep(&home, "../x", "m1", &[json!({"data":png})]).is_empty());
        let _ = fs::remove_dir_all(home);
    }
}
