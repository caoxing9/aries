use super::super::{
    diff::{self, clip},
    elicitation,
};
use serde_json::{Value, json};

pub(super) const EARLY_CALLS: &[&str] = &[
    "Bash",
    "Read",
    "Edit",
    "MultiEdit",
    "Write",
    "NotebookEdit",
    "Grep",
    "Glob",
    "WebSearch",
    "WebFetch",
];

pub(crate) fn said(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| block["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

pub(crate) fn detail(name: &str, input: &Value) -> Value {
    let field = |key: &str| input[key].clone();
    match name {
        "Bash" => json!({"type":"shell","command":field("command")}),
        "Read" => {
            json!({"type":"read","filePath":field("file_path"),"offset":field("offset"),"limit":field("limit")})
        }
        "Edit" => {
            let old = input["old_string"].as_str();
            let new = input["new_string"].as_str();
            if old.is_some() || new.is_some() {
                diff::edit_from_texts(
                    field("file_path"),
                    old.unwrap_or_default(),
                    new.unwrap_or_default(),
                )
            } else {
                json!({"type":"edit","filePath":field("file_path")})
            }
        }
        "MultiEdit" => {
            if let Some(edits) = input["edits"].as_array().filter(|list| !list.is_empty()) {
                diff::edit_from_blocks(
                    field("file_path"),
                    edits.iter().map(|edit| {
                        (
                            edit["old_string"].as_str().unwrap_or_default(),
                            edit["new_string"].as_str().unwrap_or_default(),
                        )
                    }),
                )
            } else {
                let old = input["old_string"].as_str();
                let new = input["new_string"].as_str();
                if old.is_some() || new.is_some() {
                    diff::edit_from_texts(
                        field("file_path"),
                        old.unwrap_or_default(),
                        new.unwrap_or_default(),
                    )
                } else {
                    json!({"type":"edit","filePath":field("file_path")})
                }
            }
        }
        "NotebookEdit" => match input["new_source"].as_str() {
            Some(source) if input["edit_mode"].as_str() != Some("delete") => {
                diff::edit_from_texts(field("notebook_path"), "", source)
            }
            _ => json!({"type":"edit","filePath":field("notebook_path")}),
        },
        "Write" => match input["content"].as_str() {
            Some(content) => diff::write_detail(field("file_path"), content),
            None => json!({"type":"write","filePath":field("file_path")}),
        },
        "Grep" => json!({"type":"search","query":field("pattern"),"toolName":"grep"}),
        "Glob" => json!({"type":"search","query":field("pattern"),"toolName":"glob"}),
        "WebSearch" => json!({"type":"search","query":field("query"),"toolName":"web_search"}),
        "WebFetch" => json!({"type":"fetch","url":field("url"),"prompt":field("prompt")}),
        "Task" | "Agent" => json!({
            "type": "sub_agent",
            "subAgentType": field("subagent_type"),
            "description": field("description"),
            "log": "",
        }),
        "ExitPlanMode" => json!({"type":"plan","text":field("plan")}),
        _ => crate::borrow::detail(name, input)
            .unwrap_or_else(|| json!({"type":"unknown","input":input})),
    }
}

fn raw_shell_output(text: &str, result: &Value) -> String {
    let output = match (result["stdout"].as_str(), result["stderr"].as_str()) {
        (Some(out), Some(err)) if !err.is_empty() && !out.is_empty() => {
            format!("{out}\n{err}")
        }
        (Some(out), Some(err)) => format!("{out}{err}"),
        _ => text.to_owned(),
    };
    if output.is_empty() {
        text.to_owned()
    } else {
        output
    }
}

#[cfg(test)]
pub(crate) fn answered(detail: Value, text: &str, result: &Value, failed: bool) -> Value {
    answered_named("", detail, text, result, failed)
}

pub(crate) fn answered_named(
    name: &str,
    mut detail: Value,
    text: &str,
    result: &Value,
    failed: bool,
) -> Value {
    let status = if failed { "failed" } else { "completed" };
    match detail["type"].as_str() {
        Some("shell") => {
            let raw = raw_shell_output(text, result);
            let clipped = clip(&raw);
            crate::orchestration::brief::enrich_tool_detail_with_raw(
                name,
                status,
                &mut detail,
                &Value::String(raw),
            );
            detail["output"] = json!(clipped);
            if failed
                && let Some(code) = text
                    .strip_prefix("Exit code ")
                    .and_then(|rest| rest.split_whitespace().next())
                    .and_then(|code| code.parse::<i64>().ok())
            {
                detail["exitCode"] = json!(code);
            }
        }
        Some("read") => {
            detail["content"] = json!(clip(
                result
                    .pointer("/file/content")
                    .and_then(Value::as_str)
                    .unwrap_or(text)
            ));
        }
        Some("edit") => {
            if let Some((patch, added, removed)) = diff::from_hunks(&result["structuredPatch"]) {
                detail["unifiedDiff"] = json!(clip(&patch));
                detail["addedLines"] = json!(added);
                detail["removedLines"] = json!(removed);
                if let Some(obj) = detail.as_object_mut() {
                    obj.remove("oldString");
                    obj.remove("newString");
                }
            }
        }
        Some("write") => {
            if let Some((patch, added, removed)) = diff::from_hunks(&result["structuredPatch"]) {
                detail["unifiedDiff"] = json!(clip(&patch));
                detail["addedLines"] = json!(added);
                detail["removedLines"] = json!(removed);
            } else if let (Some(orig), Some(new)) =
                (result["originalFile"].as_str(), result["content"].as_str())
            {
                let (patch, added, removed) = diff::unified_diff(orig, new);
                detail["unifiedDiff"] = json!(clip(&patch));
                detail["addedLines"] = json!(added);
                detail["removedLines"] = json!(removed);
            }
        }
        Some("search") => {
            detail["content"] = json!(clip(text));
            if result["filenames"].is_array() {
                detail["filePaths"] = result["filenames"].clone();
            }
        }
        Some("fetch") => detail["result"] = json!(clip(result["result"].as_str().unwrap_or(text))),
        Some("unknown") => {
            crate::orchestration::brief::enrich_tool_detail_with_raw(
                name,
                status,
                &mut detail,
                &Value::String(text.to_owned()),
            );
            detail["output"] = json!(clip(text));
        }
        _ => {}
    }
    detail
}

pub(super) fn answers(mut input: Value) -> Value {
    let Some(given) = input["answers"].as_object().cloned() else {
        return input;
    };
    let mut filed = serde_json::Map::new();
    for question in input["questions"].as_array().into_iter().flatten() {
        let Some(text) = question["question"].as_str() else {
            continue;
        };
        let header = question["header"]
            .as_str()
            .filter(|header| !header.is_empty())
            .unwrap_or(text);
        if let Some(answer) = given.get(text).or_else(|| given.get(header)) {
            filed.insert(text.to_owned(), answer.clone());
        }
    }
    input["answers"] = Value::Object(filed);
    input
}

pub(super) fn elicitation_params(asked: &Value) -> Value {
    json!({
        "serverName": asked["mcp_server_name"],
        "message": asked["message"],
        "mode": asked["mode"].as_str().unwrap_or("form"),
        "url": asked["url"],
        "elicitationId": asked["elicitation_id"],
        "requestedSchema": asked["requested_schema"],
        "_meta": asked["_meta"],
    })
}

pub(super) fn granted_key(params: &Value) -> (String, String) {
    (
        params["serverName"].as_str().unwrap_or_default().to_owned(),
        elicitation::subject(params),
    )
}
