use super::*;

#[test]
fn a_report_is_filed_only_when_it_is_whole_and_short() {
    let frame = |title: &str, body: &str, label: &str| {
        json!({ "type": "report", "title": title, "body": body, "label": label }).to_string()
    };
    assert_eq!(
        report_of(&frame(
            " bug: it hangs ",
            "## What happened\n\nIt hangs",
            "bug"
        )),
        Ok(Report {
            title: "bug: it hangs".into(),
            body: "## What happened\n\nIt hangs".into(),
            label: "bug".into(),
            attachments: vec![]
        })
    );
    assert_eq!(report_of(&frame("", "x", "bug")), Err("BadRequest"));
    assert_eq!(report_of(&frame("t", "  ", "bug")), Err("BadRequest"));
    assert_eq!(report_of(&frame("t", "x", "wontfix")), Err("BadRequest"));
    assert_eq!(
        report_of(&frame(&"t".repeat(TITLE_MAX + 1), "x", "bug")),
        Err("BadRequest")
    );
    assert_eq!(
        report_of(&frame("t", &"x".repeat(BODY_MAX + 1), "bug")),
        Err("BadRequest")
    );
    assert_eq!(report_of(r#"{"type":"push"}"#), Err("BadRequest"));
    assert_eq!(report_of("not json"), Err("BadRequest"));
}

#[test]
fn attachments_are_announced_few_and_small_enough() {
    let frame = |attachments: Value| {
        json!({ "type": "report", "title": "t", "body": "b", "label": "bug", "attachments": attachments }).to_string()
    };
    let r = report_of(&frame(
        json!([{ "name": "Screen [1].png", "size": 10 }, { "size": 3 }]),
    ))
    .unwrap();
    assert_eq!(
        r.attachments,
        vec![
            Attachment {
                name: "Screen 1.png".into(),
                size: 10
            },
            Attachment {
                name: "attachment 2".into(),
                size: 3
            }
        ]
    );
    assert_eq!(report_of(&frame(Value::Null)).unwrap().attachments, vec![]);
    assert_eq!(
        report_of(&frame(json!([{ "name": "x", "size": 0 }]))),
        Err("BadRequest")
    );
    assert_eq!(
        report_of(&frame(json!([{ "name": "x", "size": FILE_MAX + 1 }]))),
        Err("BadRequest")
    );
    assert_eq!(
        report_of(&frame(json!([{ "name": "x" }]))),
        Err("BadRequest")
    );
    assert_eq!(report_of(&frame(json!("x.png"))), Err("BadRequest"));
    let many: Vec<Value> = (0..=FILES_MAX).map(|_| json!({ "size": 1 })).collect();
    assert_eq!(report_of(&frame(Value::Array(many))), Err("BadRequest"));
    let big: Vec<Value> = (0..3).map(|_| json!({ "size": FILE_MAX })).collect();
    assert_eq!(
        report_of(&frame(Value::Array(big))),
        Err("BadRequest"),
        "more than FILES_TOTAL together"
    );
}

#[test]
fn a_file_is_what_its_bytes_say() {
    assert_eq!(
        kind_of(b"\x89PNG\r\n\x1a\n...."),
        Some(("png", "image/png", true))
    );
    assert_eq!(
        kind_of(&[0xFF, 0xD8, 0xFF, 0xE0]),
        Some(("jpg", "image/jpeg", true))
    );
    assert_eq!(kind_of(b"GIF89a.."), Some(("gif", "image/gif", true)));
    assert_eq!(
        kind_of(b"RIFF\0\0\0\0WEBPVP8 "),
        Some(("webp", "image/webp", true))
    );
    assert_eq!(
        kind_of(b"\0\0\0\x14ftypqt  \0\0"),
        Some(("mov", "video/quicktime", false))
    );
    assert_eq!(
        kind_of(b"\0\0\0\x18ftypmp42\0\0"),
        Some(("mp4", "video/mp4", false))
    );
    assert_eq!(
        kind_of("错误日志\nline 2".as_bytes()),
        Some(("txt", "text/plain; charset=utf-8", false))
    );
    assert_eq!(kind_of(b"MZ\x90\0\x03"), None, "a program");
    assert_eq!(kind_of(&[0xC3, 0x28]), None, "not UTF-8");
    assert!(kept_name("0123456789abcdef0123456789abcdef.png"));
    assert!(!kept_name("0123456789abcdef0123456789abcdef.exe"));
    assert!(!kept_name("../0123456789abcdef0123456789ab.png"));
    assert!(!kept_name("0123456789ABCDEF0123456789abcdef.png"));
}

#[test]
fn the_issue_shows_images_and_links_the_rest_before_its_closing_line() {
    let links = [
        Link {
            name: "shot.png".into(),
            url: "http://h/feedback/files/a.png".into(),
            image: true,
        },
        Link {
            name: "app.log".into(),
            url: "http://h/feedback/files/b.txt".into(),
            image: false,
        },
    ];
    assert_eq!(
        with_attachments(
            "## What happened\n\nIt hangs\n\n_Reported from Aries_\n",
            &links
        ),
        "## What happened\n\nIt hangs\n\n## Attachments\n\n![shot.png](http://h/feedback/files/a.png)\n\n[app.log](http://h/feedback/files/b.txt)\n\n_Reported from Aries_"
    );
    assert_eq!(
        with_attachments("x", &links[1..]),
        "x\n\n## Attachments\n\n[app.log](http://h/feedback/files/b.txt)"
    );
    assert_eq!(with_attachments("x\n", &[]), "x\n");
}

#[test]
fn ranges_are_inside_the_file() {
    assert_eq!(byte_range("bytes=0-1", 10), Some((0, 1)));
    assert_eq!(byte_range("bytes=4-", 10), Some((4, 9)));
    assert_eq!(byte_range("bytes=-3", 10), Some((7, 9)));
    assert_eq!(byte_range("bytes=5-100", 10), Some((5, 9)));
    assert_eq!(byte_range("bytes=10-", 10), None);
    assert_eq!(byte_range("bytes=0-1,3-4", 10), None);
    assert_eq!(byte_range("items=0-1", 10), None);
}

#[test]
fn the_oldest_files_go_past_the_limit() {
    let dir = crate::tests::temp_dir("prune");
    for (i, name) in ["old", "mid", "new"].iter().enumerate() {
        let path = dir.join(name);
        std::fs::write(&path, [0u8; 10]).unwrap();
        let when = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000 + i as u64);
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(when)
            .unwrap();
    }
    prune(&dir, 20);
    let mut left: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    left.sort();
    assert_eq!(left, ["mid", "new"]);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn an_address_files_five_an_hour() {
    let desk = Desk::new(None);
    let (a, b): (IpAddr, IpAddr) = ("10.0.0.1".parse().unwrap(), "10.0.0.2".parse().unwrap());
    let now = Instant::now();
    for _ in 0..PER_ADDRESS {
        assert!(desk.allow(Some(a), now));
    }
    assert!(!desk.allow(Some(a), now), "the sixth in the hour");
    assert!(desk.allow(Some(b), now), "another address");
    assert!(desk.allow(Some(a), now + HOUR), "an hour later");
}

/// A stand-in for GitHub's API: one request at a time, recorded,
/// answered `status` with `body`.
async fn github(status: u16, body: &'static str) -> (String, Arc<Mutex<Vec<String>>>) {
    github_by(move |_| (status, body.to_owned())).await
}

/// A stand-in for GitHub's API that answers each request as `answer`
/// says for its request line: its address, and the requests it was sent.
async fn github_by(
    answer: impl Fn(&str) -> (u16, String) + Send + 'static,
) -> (String, Arc<Mutex<Vec<String>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let kept = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 8192];
            // Head and body: until the body is as long as it says.
            loop {
                let Ok(n) = stream.read(&mut chunk).await else {
                    break;
                };
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&buf).to_string();
                if let Some(at) = text.find("\r\n\r\n") {
                    let length = text[..at]
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                        })
                        .unwrap_or(0);
                    if buf.len() >= at + 4 + length {
                        break;
                    }
                }
            }
            let request = String::from_utf8_lossy(&buf).to_string();
            let (status, body) = answer(request.lines().next().unwrap_or_default());
            kept.lock().unwrap().push(request);
            let reply = format!(
                "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(reply.as_bytes()).await;
        }
    });
    (base, seen)
}

#[tokio::test]
async fn a_report_becomes_an_issue_with_the_relay_s_token() {
    use crate::tests::{connect, next_json, send, start_with, temp_dir};
    let (api, seen) = github(201, r#"{"html_url":"https://github.com/o/r/issues/7"}"#).await;
    let dir = temp_dir("feedback");
    let desk = Desk::new(Some((api, "o/r".into(), "secret-token".into())));
    let addr = start_with(crate::push::Gateway::new(&dir, None), desk).await;

    let mut ws = connect(&addr, "/feedback").await;
    send(&mut ws, json!({ "type": "report", "title": "bug: it hangs", "body": "## What happened\n\nIt hangs", "label": "bug" })).await;
    assert_eq!(
        next_json(&mut ws).await,
        json!({ "type": "filed", "ok": true, "url": "https://github.com/o/r/issues/7" })
    );
    let request = seen.lock().unwrap()[0].clone();
    assert!(request.starts_with("POST /repos/o/r/issues "), "{request}");
    assert!(
        request
            .to_ascii_lowercase()
            .contains("authorization: bearer secret-token")
    );
    let body: Value =
        serde_json::from_str(&request[request.find("\r\n\r\n").unwrap() + 4..]).unwrap();
    assert_eq!(
        (body["title"].as_str(), body["labels"].clone()),
        (Some("bug: it hangs"), json!(["bug"]))
    );
    assert!(
        body["body"]
            .as_str()
            .unwrap()
            .starts_with("## What happened\n\nIt hangs")
    );

    // Not a report: nothing goes to GitHub.
    let mut ws = connect(&addr, "/feedback").await;
    send(
        &mut ws,
        json!({ "type": "report", "title": "", "body": "x", "label": "bug" }),
    )
    .await;
    assert_eq!(
        next_json(&mut ws).await,
        json!({ "type": "filed", "ok": false, "reason": "BadRequest" })
    );
    assert_eq!(seen.lock().unwrap().len(), 1);

    // GitHub refuses: said, not hidden.
    let (api, _) = github(403, r#"{"message":"Resource not accessible"}"#).await;
    let addr = start_with(
        crate::push::Gateway::new(&dir, None),
        Desk::new(Some((api, "o/r".into(), "t".into()))),
    )
    .await;
    let mut ws = connect(&addr, "/feedback").await;
    send(
        &mut ws,
        json!({ "type": "report", "title": "t", "body": "b", "label": "question" }),
    )
    .await;
    assert_eq!(next_json(&mut ws).await["reason"], "Unreachable");

    // No token: not configured.
    let addr = start_with(crate::push::Gateway::new(&dir, None), Desk::new(None)).await;
    let mut ws = connect(&addr, "/feedback").await;
    send(
        &mut ws,
        json!({ "type": "report", "title": "t", "body": "b", "label": "bug" }),
    )
    .await;
    assert_eq!(next_json(&mut ws).await["reason"], "NotConfigured");
    let _ = std::fs::remove_dir_all(dir);
}

/// A throwaway RSA key, as GitHub gives an app's (PKCS#1 PEM). Made
/// here, with `openssl`, so that no private key is kept in the repository.
fn app_key() -> String {
    let made = std::process::Command::new("openssl")
        .args(["genrsa", "-traditional", "2048"])
        .output();
    let made = match made {
        Ok(out) if out.status.success() => out,
        // OpenSSL before 3 has no `-traditional`, and writes PKCS#1 already.
        _ => std::process::Command::new("openssl")
            .args(["genrsa", "2048"])
            .output()
            .expect("openssl makes the test key"),
    };
    String::from_utf8(made.stdout).unwrap()
}

#[test]
fn an_app_signs_its_token_with_its_key() {
    use base64::Engine;
    let app = App::new("123456", &app_key()).unwrap();
    let jwt = app.jwt(1_700_000_000);
    let parts: Vec<&str> = jwt.split('.').collect();
    let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let head: Value = serde_json::from_slice(&b64.decode(parts[0]).unwrap()).unwrap();
    let claims: Value = serde_json::from_slice(&b64.decode(parts[1]).unwrap()).unwrap();
    assert_eq!(head, json!({ "alg": "RS256", "typ": "JWT" }));
    assert_eq!(
        claims,
        json!({ "iat": 1_700_000_000 - 60, "exp": 1_700_000_000 + 540, "iss": "123456" })
    );
    let public = ring::signature::UnparsedPublicKey::new(
        &ring::signature::RSA_PKCS1_2048_8192_SHA256,
        app.key.public().as_ref(),
    );
    public
        .verify(
            format!("{}.{}", parts[0], parts[1]).as_bytes(),
            &b64.decode(parts[2]).unwrap(),
        )
        .unwrap();

    assert!(App::new("not a number", &app_key()).is_err());
    assert!(
        App::new(
            "1",
            "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\n"
        )
        .is_err()
    );
    assert!(App::new("1", "").is_err());
}

#[tokio::test]
async fn an_app_files_with_its_installation_s_token_and_keeps_it() {
    use crate::tests::{connect, next_json, send, start_with, temp_dir};
    let given = Arc::new(Mutex::new(0));
    let count = given.clone();
    let (api, seen) = github_by(
        move |line| match line.split(' ').take(2).collect::<Vec<_>>()[..] {
            ["GET", "/repos/o/r/installation"] => (200, r#"{"id":42}"#.into()),
            ["POST", "/app/installations/42/access_tokens"] => {
                *count.lock().unwrap() += 1;
                (
                    201,
                    format!(
                        r#"{{"token":"ghs_{}","expires_at":"2099-01-01T00:00:00Z"}}"#,
                        count.lock().unwrap()
                    ),
                )
            }
            ["POST", "/repos/o/r/issues"] => (
                201,
                r#"{"html_url":"https://github.com/o/r/issues/9"}"#.into(),
            ),
            _ => (404, "{}".into()),
        },
    )
    .await;
    let dir = temp_dir("feedback-app");
    let desk = Desk::as_app(api, "o/r".into(), App::new("7", &app_key()).unwrap());
    let addr = start_with(crate::push::Gateway::new(&dir, None), desk).await;
    for _ in 0..2 {
        let mut ws = connect(&addr, "/feedback").await;
        send(
            &mut ws,
            json!({ "type": "report", "title": "bug: t", "body": "b", "label": "bug" }),
        )
        .await;
        assert_eq!(
            next_json(&mut ws).await,
            json!({ "type": "filed", "ok": true, "url": "https://github.com/o/r/issues/9" })
        );
    }
    let seen = seen.lock().unwrap().clone();
    let lines: Vec<&str> = seen.iter().map(|r| r.lines().next().unwrap()).collect();
    // The installation's token is asked for once, with the app's JWT, and used for both.
    assert_eq!(lines.len(), 4, "{lines:?}");
    assert!(
        lines[0].starts_with("GET /repos/o/r/installation ")
            && lines[1].starts_with("POST /app/installations/42/access_tokens ")
    );
    assert!(
        seen[0]
            .to_ascii_lowercase()
            .contains("authorization: bearer ey")
    );
    for issue in &seen[2..] {
        assert!(
            issue.starts_with("POST /repos/o/r/issues ")
                && issue
                    .to_ascii_lowercase()
                    .contains("authorization: bearer ghs_1"),
            "{issue}"
        );
    }
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn an_app_whose_token_is_refused_gets_a_new_one_once() {
    use crate::tests::{connect, next_json, send, start_with, temp_dir};
    let given = Arc::new(Mutex::new(0));
    let count = given.clone();
    let (api, seen) = github_by(
        move |line| match line.split(' ').take(2).collect::<Vec<_>>()[..] {
            ["GET", "/repos/o/r/installation"] => (200, r#"{"id":42}"#.into()),
            ["POST", "/app/installations/42/access_tokens"] => {
                *count.lock().unwrap() += 1;
                (
                    201,
                    format!(r#"{{"token":"ghs_{}"}}"#, count.lock().unwrap()),
                )
            }
            // The first token is refused, as a revoked one is.
            ["POST", "/repos/o/r/issues"] if *count.lock().unwrap() < 2 => {
                (401, r#"{"message":"Bad credentials"}"#.into())
            }
            ["POST", "/repos/o/r/issues"] => (
                201,
                r#"{"html_url":"https://github.com/o/r/issues/10"}"#.into(),
            ),
            _ => (404, "{}".into()),
        },
    )
    .await;
    let dir = temp_dir("feedback-app-refused");
    let desk = Desk::as_app(api, "o/r".into(), App::new("7", &app_key()).unwrap());
    let addr = start_with(crate::push::Gateway::new(&dir, None), desk).await;
    let mut ws = connect(&addr, "/feedback").await;
    send(
        &mut ws,
        json!({ "type": "report", "title": "bug: t", "body": "b", "label": "bug" }),
    )
    .await;
    assert_eq!(
        next_json(&mut ws).await["url"],
        "https://github.com/o/r/issues/10"
    );
    assert_eq!(*given.lock().unwrap(), 2);
    let issues = seen
        .lock()
        .unwrap()
        .iter()
        .filter(|r| r.starts_with("POST /repos/o/r/issues "))
        .count();
    assert_eq!(issues, 2);
    let _ = std::fs::remove_dir_all(dir);
}

/// One HTTP request to the relay: the status line, the head and the body.
async fn get(addr: &str, path: &str, extra: &str) -> (String, Vec<u8>) {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    stream
        .write_all(format!("GET {path} HTTP/1.1\r\nhost: {addr}\r\n{extra}\r\n").as_bytes())
        .await
        .unwrap();
    let mut all = Vec::new();
    stream.read_to_end(&mut all).await.unwrap();
    let at = all.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    (
        String::from_utf8_lossy(&all[..at]).into_owned(),
        all[at + 4..].to_vec(),
    )
}

#[tokio::test]
async fn attachments_are_kept_linked_and_served() {
    use crate::tests::{connect, next_json, send, start_with, temp_dir};
    let (api, seen) = github(201, r#"{"html_url":"https://github.com/o/r/issues/8"}"#).await;
    let dir = temp_dir("feedback-files");
    let files = dir.join("feedback");
    let desk = Desk::new(Some((api, "o/r".into(), "t".into()))).with_files(files.clone(), None);
    let addr = start_with(crate::push::Gateway::new(&dir, None), desk).await;

    let png = b"\x89PNG\r\n\x1a\nnot really".to_vec();
    let log = "line 1\nline 2\n".as_bytes().to_vec();
    let mut ws = connect(&addr, "/feedback").await;
    send(
        &mut ws,
        json!({ "type": "report", "title": "bug: t", "body": "## What happened\n\nb\n\n_Reported from Aries_\n", "label": "bug",
                "attachments": [{ "name": "shot.png", "size": png.len() }, { "name": "app.log", "size": log.len() }] }),
    )
    .await;
    ws.send(Message::Binary(png.clone().into())).await.unwrap();
    ws.send(Message::Binary(log.clone().into())).await.unwrap();
    assert_eq!(
        next_json(&mut ws).await,
        json!({ "type": "filed", "ok": true, "url": "https://github.com/o/r/issues/8", "attachments": 2 })
    );

    let request = seen.lock().unwrap()[0].clone();
    let body: Value =
        serde_json::from_str(&request[request.find("\r\n\r\n").unwrap() + 4..]).unwrap();
    let body = body["body"].as_str().unwrap().to_owned();
    let base = format!("http://{addr}/feedback/files/");
    let urls: Vec<&str> = body
        .match_indices(&base)
        .map(|(at, _)| body[at..].split(')').next().unwrap())
        .collect();
    assert_eq!(urls.len(), 2, "{body}");
    assert!(
        body.contains(&format!("![shot.png]({})", urls[0])),
        "{body}"
    );
    assert!(
        body.contains(&format!("[app.log]({})", urls[1])) && urls[1].ends_with(".txt"),
        "{body}"
    );
    assert!(body.find("## Attachments").unwrap() < body.find("_Reported from Aries_").unwrap());

    let path = |url: &str| url.trim_start_matches(&format!("http://{addr}")).to_owned();
    let (head, got) = get(&addr, &path(urls[0]), "").await;
    assert!(
        head.starts_with("HTTP/1.1 200")
            && head.contains("content-type: image/png")
            && head.contains("nosniff"),
        "{head}"
    );
    assert_eq!(got, png);
    let (head, got) = get(&addr, &path(urls[1]), "range: bytes=0-5\r\n").await;
    assert!(
        head.starts_with("HTTP/1.1 206")
            && head.contains(&format!("content-range: bytes 0-5/{}", log.len())),
        "{head}"
    );
    assert_eq!(got, b"line 1");
    assert!(
        get(&addr, "/feedback/files/../push.key", "")
            .await
            .0
            .starts_with("HTTP/1.1 404")
    );
    assert!(
        get(
            &addr,
            "/feedback/files/0123456789abcdef0123456789abcdef.png",
            ""
        )
        .await
        .0
        .starts_with("HTTP/1.1 404")
    );

    // An attachment not what was announced: nothing filed, nothing kept.
    let mut ws = connect(&addr, "/feedback").await;
    send(&mut ws, json!({ "type": "report", "title": "t", "body": "b", "label": "bug", "attachments": [{ "name": "a.png", "size": 3 }, { "name": "b", "size": 2 }] })).await;
    ws.send(Message::Binary(b"abc".to_vec().into()))
        .await
        .unwrap();
    ws.send(Message::Binary(vec![0xFF, 0x00].into()))
        .await
        .unwrap();
    assert_eq!(next_json(&mut ws).await["reason"], "BadRequest");
    assert_eq!(seen.lock().unwrap().len(), 1);
    assert_eq!(std::fs::read_dir(&files).unwrap().count(), 2);

    // A relay keeping no files files no attachments.
    let (api, _) = github(201, r#"{"html_url":"https://github.com/o/r/issues/9"}"#).await;
    let addr = start_with(
        crate::push::Gateway::new(&dir, None),
        Desk::new(Some((api, "o/r".into(), "t".into()))),
    )
    .await;
    let mut ws = connect(&addr, "/feedback").await;
    send(&mut ws, json!({ "type": "report", "title": "t", "body": "b", "label": "bug", "attachments": [{ "size": 1 }] })).await;
    assert_eq!(next_json(&mut ws).await["reason"], "Unreachable");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn everyone_files_sixty_an_hour() {
    let desk = Desk::new(None);
    let now = Instant::now();
    for i in 0..IN_ALL {
        let ip: IpAddr = format!("10.0.{}.{}", i / 200, i % 200 + 1).parse().unwrap();
        assert!(desk.allow(Some(ip), now));
    }
    assert!(!desk.allow(Some("10.9.9.9".parse().unwrap()), now));
}
