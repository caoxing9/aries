use serde_json::{Value, json};
use std::io;

pub(crate) fn join_instructions(a: Option<&str>, b: Option<&str>) -> Option<String> {
    match (
        a.map(str::trim).filter(|s| !s.is_empty()),
        b.map(str::trim).filter(|s| !s.is_empty()),
    ) {
        (Some(x), Some(y)) => Some(format!("{x}\n\n{y}")),
        (Some(x), None) => Some(x.to_owned()),
        (None, Some(y)) => Some(y.to_owned()),
        (None, None) => None,
    }
}

pub(crate) fn image(image: &Value) -> io::Result<(&str, &str, &str)> {
    let data = image["data"]
        .as_str()
        .ok_or_else(|| io::Error::other("Missing image data"))?;
    let mime = image["mimeType"].as_str().unwrap_or_default();
    let extension = match mime {
        "image/png" => ".png",
        "image/jpeg" => ".jpg",
        "image/webp" => ".webp",
        "image/gif" => ".gif",
        _ => return Err(io::Error::other("Unsupported image type")),
    };
    Ok((mime, extension, data))
}

#[derive(Debug, PartialEq)]
pub(crate) enum Piece<'a> {
    Text(&'a str),
    Image(&'a Value),
}

pub(crate) fn pieces<'a>(text: &'a str, images: &'a [Value]) -> Vec<Piece<'a>> {
    let mut out = Vec::new();
    let words = |out: &mut Vec<Piece<'a>>, s: &'a str| {
        if !s.trim().is_empty() {
            out.push(Piece::Text(s));
        }
    };
    let (mut at, mut after) = (0, Vec::new());
    for image in images {
        let end = image["name"]
            .as_str()
            .filter(|n| !n.trim().is_empty())
            .and_then(|name| {
                let mark = format!("[{}]", name.trim());
                text[at..].find(&mark).map(|i| at + i + mark.len())
            });
        match end {
            Some(end) => {
                words(&mut out, &text[at..end]);
                out.push(Piece::Image(image));
                at = end;
            }
            None => after.push(image),
        }
    }
    words(&mut out, &text[at..]);
    out.extend(after.into_iter().map(Piece::Image));
    out
}

pub(crate) fn tool(
    call: &str,
    name: &str,
    status: &str,
    mut detail: Value,
    error: Option<&str>,
) -> Value {
    if detail["type"] == "sub_agent"
        && matches!(name, "Task" | "Agent")
        && detail.get("subagentIds").is_none()
    {
        let trimmed = call.trim();
        if !trimmed.is_empty() {
            detail["subagentIds"] = json!([trimmed]);
        }
    }
    crate::orchestration::brief::enrich_tool_detail(name, status, &mut detail);
    let detail = super::super::diff::normalize_tool_detail(detail);
    let mut item = json!({"type":"tool_call","callId":call,"name":name,"status":status,"detail":null,"error":error});
    item["detail"] = detail;
    item
}
