use super::*;
use std::sync::{Arc, Mutex};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

async fn spawn_mock_server(
    responses: Vec<(&'static str, String)>,
) -> (String, Arc<Mutex<Vec<String>>>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let seen_clone = Arc::clone(&seen);
    let handle = tokio::spawn(async move {
        for (status_line, body) in responses {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let mut buf = vec![0u8; 8192];
            let n = socket.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            seen_clone.lock().unwrap().push(req);
            let reply = format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = socket.write_all(reply.as_bytes()).await;
            let _ = socket.shutdown().await;
        }
    });
    (format!("http://{addr}"), seen, handle)
}

#[test]
fn model_list_urls_asks_under_versioned_root_for_codex() {
    assert_eq!(
        model_list_urls("codex", "https://gw.example.com/v1/"),
        vec![
            "https://gw.example.com/v1/models",
            "https://gw.example.com/v1/v1/models",
        ]
    );
}

#[test]
fn model_list_urls_adds_v1_for_claude_and_looks_beside_anthropic() {
    assert_eq!(
        model_list_urls("claude", "https://api.deepseek.com/anthropic"),
        vec![
            "https://api.deepseek.com/anthropic/v1/models",
            "https://api.deepseek.com/anthropic/models",
            "https://api.deepseek.com/v1/models",
            "https://api.deepseek.com/models",
        ]
    );
    assert_eq!(
        model_list_urls("claude", "https://gw.example.com/api/anthropic/"),
        vec![
            "https://gw.example.com/api/anthropic/v1/models",
            "https://gw.example.com/api/anthropic/models",
            "https://gw.example.com/v1/models",
            "https://gw.example.com/models",
        ]
    );
}

#[test]
fn model_list_urls_rejects_non_urls_and_whitespace_or_control_chars() {
    assert!(model_list_urls("codex", "gw.example.com").is_empty());
    assert!(model_list_urls("claude", "").is_empty());
    assert!(model_list_urls("codex", "https://gw.example.com/has space").is_empty());
    assert!(model_list_urls("codex", "https://gw.example.com/\r\ninjected").is_empty());
    assert!(model_list_urls("other", "https://gw.example.com").is_empty());
}

#[test]
fn model_ids_of_reads_openai_anthropic_bare_array_and_gemini_names() {
    assert_eq!(
        model_ids_of(&json!({
            "object": "list",
            "data": [
                { "id": "a" },
                { "id": "b", "display_name": "B" },
                { "id": "a" },
                {}
            ]
        })),
        Some(vec!["a".into(), "b".into()])
    );
    assert_eq!(
        model_ids_of(&json!(["x", "y"])),
        Some(vec!["x".into(), "y".into()])
    );
    assert_eq!(
        model_ids_of(&json!({ "models": [{ "name": "models/gemini-pro" }] })),
        Some(vec!["gemini-pro".into()])
    );
}

#[test]
fn model_ids_of_answers_none_for_non_list() {
    assert_eq!(model_ids_of(&json!({ "error": { "message": "no" } })), None);
    assert_eq!(model_ids_of(&json!("<html>")), None);
}

#[tokio::test]
async fn fetch_returns_openai_and_anthropic_model_ids_with_expected_headers() {
    let body = json!({
        "object": "list",
        "data": [{ "id": "claude-opus-4-6" }, { "id": "claude-sonnet-4-6" }]
    })
    .to_string();
    let (base, seen, handle) = spawn_mock_server(vec![("200 OK", body)]).await;

    let res = fetch("claude", &base, r#"  sk-test-"quoted"\key  "#).await;
    assert_eq!(
        res,
        json!({ "ok": true, "ids": ["claude-opus-4-6", "claude-sonnet-4-6"] })
    );
    handle.await.unwrap();
    let requests = seen.lock().unwrap();
    assert_eq!(requests.len(), 1);
    let lower = requests[0].to_ascii_lowercase();
    assert!(
        requests[0].starts_with("GET /v1/models HTTP/"),
        "{}",
        requests[0]
    );
    assert!(
        lower.contains(r#"authorization: bearer sk-test-"quoted"\key"#),
        "{}",
        requests[0]
    );
    assert!(
        lower.contains(r#"x-api-key: sk-test-"quoted"\key"#),
        "{}",
        requests[0]
    );
    assert!(
        lower.contains("anthropic-version: 2023-06-01"),
        "{}",
        requests[0]
    );
}

#[tokio::test]
async fn fetch_short_circuits_on_401_without_trying_next_url() {
    let (base, seen, handle) = spawn_mock_server(vec![(
        "401 Unauthorized",
        json!({ "error": "bad key" }).to_string(),
    )])
    .await;

    let res = fetch("codex", &base, "bad-key").await;
    assert_eq!(res, json!({ "ok": false, "error": "HTTP 401" }));
    handle.await.unwrap();
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn fetch_falls_back_to_second_url_after_404() {
    let (base, seen, handle) = spawn_mock_server(vec![
        ("404 Not Found", "not found".into()),
        (
            "200 OK",
            json!({ "data": [{ "id": "gpt-5.4" }] }).to_string(),
        ),
    ])
    .await;

    let res = fetch("codex", &base, "sk-codex").await;
    assert_eq!(res, json!({ "ok": true, "ids": ["gpt-5.4"] }));
    handle.await.unwrap();
    let requests = seen.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert!(
        requests[0].starts_with("GET /models HTTP/"),
        "{}",
        requests[0]
    );
    assert!(
        requests[1].starts_with("GET /v1/models HTTP/"),
        "{}",
        requests[1]
    );
}

#[tokio::test]
async fn fetch_returns_no_model_list_for_invalid_json_and_validates_inputs() {
    let (base, seen, handle) = spawn_mock_server(vec![
        ("200 OK", "<html>not json</html>".into()),
        ("200 OK", "{}".into()),
    ])
    .await;

    let res = fetch("codex", &base, "").await;
    assert_eq!(res, json!({ "ok": false, "error": "no model list" }));
    handle.await.unwrap();
    assert_eq!(seen.lock().unwrap().len(), 2);

    assert_eq!(
        fetch("gemini", &base, "key").await,
        json!({ "ok": false, "error": "bad request" })
    );
    assert_eq!(
        fetch("claude", "not-a-url", "key").await,
        json!({ "ok": false, "error": "not a URL" })
    );
    assert_eq!(
        fetch("claude", &base, "sk-good\r\nX-Injected: 1").await,
        json!({ "ok": false, "error": "bad request" })
    );
}
