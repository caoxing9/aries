//! `/feedback` (WebSocket, JSON text frames): an issue reported from
//! Aries by someone with no GitHub account. The relay files it in the
//! repository with its own token, so the app keeps none.
//!
//! The app sends one frame, then one binary frame for each attachment it
//! announced, in order, and gets one frame back; then the socket closes:
//!
//! ```json
//! { "type": "report", "title": "bug: …", "body": "## What happened …", "label": "bug",
//!   "attachments": [{ "name": "Screenshot.png", "size": 48213 }] }
//! { "type": "filed", "ok": true, "url": "https://github.com/…/issues/12", "attachments": 1 }
//! { "type": "filed", "ok": false, "reason": "RateLimited" }
//! ```
//!
//! `label` is one of `bug`, `enhancement`, `question`. Reasons:
//! `NotConfigured` (no token here), `BadRequest`, `RateLimited`,
//! `Unreachable` (GitHub did not take it, or the attachments could not be
//! kept). `attachments`, the number kept, is there only when there were
//! some: an app that sent some and finds none was answered by an older
//! relay, which filed the issue without them.
//!
//! Attachments (`attachments` may be left out): images (PNG, JPEG, GIF,
//! WebP), videos (MP4, QuickTime) and text, told apart by their bytes, not
//! their names; at most `FILES_MAX`, `FILE_MAX` bytes each and
//! `FILES_TOTAL` together. GitHub's API takes no files, so the relay keeps
//! them itself, in `$RELAY_STATE_DIR/feedback/` under names no one can
//! guess, and serves them on the same port (plain HTTP,
//! `GET /feedback/files/<name>`); the issue links them under
//! "Attachments", images shown. Past `STORE_MAX` the oldest are deleted.
//!
//! Configuration (environment): a GitHub App the issues are filed as
//! (`FEEDBACK_GITHUB_APP_ID` and `FEEDBACK_GITHUB_APP_KEY_FILE`, its
//! private key's `.pem`; installed on the repository with Issues: write),
//! or else `FEEDBACK_GITHUB_TOKEN` (a fine-grained token with Issues:
//! write on the repository alone, filing as its account), `FEEDBACK_REPO`
//! (default `caoxing9/aries`), `FEEDBACK_FILES_URL` (where the files are
//! seen from outside, e.g. `https://relay.example.com/feedback/files`;
//! default `http://` + the host the app connected to). Without either
//! every report is answered `NotConfigured`. `FEEDBACK_GITHUB_API` puts a
//! stand-in in place of `https://api.github.com` (`desktop/e2e/feedback.mjs`).

use std::{
    collections::{HashMap, VecDeque},
    net::IpAddr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};
use tokio_tungstenite::{WebSocketStream, tungstenite::Message};

/// Reports from one address in an hour.
const PER_ADDRESS: usize = 5;
/// Reports from everyone in an hour.
const IN_ALL: usize = 60;
const HOUR: Duration = Duration::from_secs(60 * 60);
/// How long the app has to send its report.
const WAIT: Duration = Duration::from_secs(30);
/// How long it has for each attachment.
const FILE_WAIT: Duration = Duration::from_secs(120);
const TITLE_MAX: usize = 200;
const BODY_MAX: usize = 12_000;
const LABELS: [&str; 3] = ["bug", "enhancement", "question"];
/// Attachments in a report.
pub const FILES_MAX: usize = 5;
/// Bytes in one attachment.
pub const FILE_MAX: usize = 10 * 1024 * 1024;
/// Bytes in a report's attachments together.
pub const FILES_TOTAL: usize = 20 * 1024 * 1024;
/// Bytes kept in all, the oldest deleted past it.
const STORE_MAX: u64 = 2 * 1024 * 1024 * 1024;
/// An attachment's name, in characters.
const NAME_MAX: usize = 80;

/// An attachment announced: what the app called it, and its size.
#[derive(Debug, PartialEq)]
pub struct Attachment {
    pub name: String,
    pub size: usize,
}

/// A report, checked.
#[derive(Debug, PartialEq)]
pub struct Report {
    pub title: String,
    pub body: String,
    pub label: String,
    pub attachments: Vec<Attachment>,
}

/// The report in a frame, if it is one worth filing.
pub fn report_of(frame: &str) -> Result<Report, &'static str> {
    let v: Value = serde_json::from_str(frame).map_err(|_| "BadRequest")?;
    if v.get("type").and_then(Value::as_str) != Some("report") {
        return Err("BadRequest");
    }
    let s = |k: &str| {
        v.get(k)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_owned()
    };
    let (title, body, label) = (s("title"), s("body"), s("label"));
    if title.is_empty()
        || body.is_empty()
        || title.chars().count() > TITLE_MAX
        || body.chars().count() > BODY_MAX
        || !LABELS.contains(&label.as_str())
    {
        return Err("BadRequest");
    }
    let attachments = match v.get("attachments") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(list)) => list
            .iter()
            .enumerate()
            .map(|(i, a)| {
                let size = a
                    .get("size")
                    .and_then(Value::as_u64)
                    .filter(|&n| n > 0 && n <= FILE_MAX as u64)?;
                Some(Attachment {
                    name: name_of(a.get("name").and_then(Value::as_str).unwrap_or_default(), i),
                    size: size as usize,
                })
            })
            .collect::<Option<Vec<_>>>()
            .ok_or("BadRequest")?,
        Some(_) => return Err("BadRequest"),
    };
    if attachments.len() > FILES_MAX
        || attachments.iter().map(|a| a.size).sum::<usize>() > FILES_TOTAL
    {
        return Err("BadRequest");
    }
    Ok(Report {
        title,
        body,
        label,
        attachments,
    })
}

/// An attachment's name as the issue shows it: nothing that would break
/// its Markdown, not too long, `attachment N` when nothing is left.
fn name_of(name: &str, i: usize) -> String {
    let kept: String = name
        .chars()
        .filter(|c| !c.is_control() && !"[]()<>`*_!\\|#".contains(*c))
        .take(NAME_MAX)
        .collect();
    let kept = kept.trim();
    if kept.is_empty() {
        format!("attachment {}", i + 1)
    } else {
        kept.to_owned()
    }
}

/// What a file is, by its first bytes: its extension, its content type,
/// and whether the issue shows it as an image. `None`: not one taken.
pub fn kind_of(bytes: &[u8]) -> Option<(&'static str, &'static str, bool)> {
    let at = |range: std::ops::Range<usize>| bytes.get(range);
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(("png", "image/png", true))
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(("jpg", "image/jpeg", true))
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(("gif", "image/gif", true))
    } else if at(0..4) == Some(b"RIFF") && at(8..12) == Some(b"WEBP") {
        Some(("webp", "image/webp", true))
    } else if at(4..8) == Some(b"ftyp") {
        Some(if at(8..12) == Some(b"qt  ") {
            ("mov", "video/quicktime", false)
        } else {
            ("mp4", "video/mp4", false)
        })
    } else if !bytes.contains(&0) && std::str::from_utf8(bytes).is_ok() {
        Some(("txt", "text/plain; charset=utf-8", false))
    } else {
        None
    }
}

/// The content type of a kept file, by its extension.
fn type_of(ext: &str) -> &'static str {
    match ext {
        "png" => "image/png",
        "jpg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "mov" => "video/quicktime",
        "mp4" => "video/mp4",
        _ => "text/plain; charset=utf-8",
    }
}

/// Whether `name` is one the relay would have given a file: 32 hex digits
/// and an extension it uses. Nothing else is ever read from the folder.
fn kept_name(name: &str) -> bool {
    let Some((id, ext)) = name.split_once('.') else {
        return false;
    };
    id.len() == 32
        && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && ["png", "jpg", "gif", "webp", "mov", "mp4", "txt"].contains(&ext)
}

/// A kept attachment, as the issue links it.
#[derive(Debug, Clone, PartialEq)]
pub struct Link {
    pub name: String,
    pub url: String,
    pub image: bool,
}

/// The issue's body with its attachments: images shown, the rest linked,
/// before the app's closing line when it has one.
pub fn with_attachments(body: &str, links: &[Link]) -> String {
    if links.is_empty() {
        return body.to_owned();
    }
    let mut section = String::from("## Attachments\n\n");
    for l in links {
        let (name, url) = (&l.name, &l.url);
        section += &if l.image {
            format!("![{name}]({url})\n\n")
        } else {
            format!("[{name}]({url})\n\n")
        };
    }
    const CLOSING: &str = "_Reported from Aries_";
    let body = body.trim_end();
    match body.strip_suffix(CLOSING) {
        Some(head) => format!("{head}{section}{CLOSING}"),
        None => format!("{body}\n\n{}", section.trim_end()),
    }
}

/// At most `limit` in any hour.
#[derive(Default)]
struct Hour(VecDeque<Instant>);

impl Hour {
    fn allow(&mut self, limit: usize, now: Instant) -> bool {
        while self
            .0
            .front()
            .is_some_and(|t| now.duration_since(*t) >= HOUR)
        {
            self.0.pop_front();
        }
        if self.0.len() >= limit {
            return false;
        }
        self.0.push_back(now);
        true
    }
}

struct GitHub {
    /// `https://api.github.com`, or a test's.
    api: String,
    repo: String,
    auth: Auth,
    client: reqwest::Client,
}

/// How the relay signs in to GitHub.
enum Auth {
    /// A token of an account's: issues are filed as that account.
    Token(String),
    /// A GitHub App's: issues are filed as the app (`<name>[bot]`).
    App(Box<App>),
}

/// A GitHub App: its id, its private key, and the token of its
/// installation on the repository while it is good.
pub struct App {
    id: String,
    key: ring::signature::RsaKeyPair,
    token: tokio::sync::Mutex<Option<(String, Instant)>>,
}

/// How long an installation token is used: GitHub's last an hour.
const APP_TOKEN_FOR: Duration = Duration::from_secs(50 * 60);

impl App {
    /// From the app's id and its private key as GitHub gives it (PEM,
    /// PKCS#1 or PKCS#8).
    pub fn new(id: &str, pem: &str) -> Result<Self, String> {
        let id = id.trim();
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
            return Err("the app id is not a number".into());
        }
        let der = pem_der(pem).ok_or("the key is not PEM")?;
        let key = ring::signature::RsaKeyPair::from_der(&der)
            .or_else(|_| ring::signature::RsaKeyPair::from_pkcs8(&der))
            .map_err(|e| format!("the key is not an RSA private key: {e}"))?;
        Ok(Self {
            id: id.to_owned(),
            key,
            token: tokio::sync::Mutex::new(None),
        })
    }

    /// The app's own token (a JWT, RS256), good for nine minutes from
    /// `now` (seconds since 1970), issued a minute back for clocks behind.
    fn jwt(&self, now: u64) -> String {
        use base64::Engine;
        let b64 = |bytes: &[u8]| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
        let head = b64(br#"{"alg":"RS256","typ":"JWT"}"#);
        let claims = b64(
            json!({ "iat": now.saturating_sub(60), "exp": now + 9 * 60, "iss": self.id })
                .to_string()
                .as_bytes(),
        );
        let signed = format!("{head}.{claims}");
        let mut signature = vec![0; self.key.public().modulus_len()];
        self.key
            .sign(
                &ring::signature::RSA_PKCS1_SHA256,
                &ring::rand::SystemRandom::new(),
                signed.as_bytes(),
                &mut signature,
            )
            .expect("an RSA key signs");
        format!("{signed}.{}", b64(&signature))
    }
}

/// The DER bytes of the first PEM block in `pem`.
fn pem_der(pem: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    let body: String = pem
        .lines()
        .map(str::trim)
        .skip_while(|l| !l.starts_with("-----BEGIN "))
        .skip(1)
        .take_while(|l| !l.starts_with("-----END "))
        .collect();
    base64::engine::general_purpose::STANDARD
        .decode(body)
        .ok()
        .filter(|d| !d.is_empty())
}

impl GitHub {
    /// A request to the API, with what GitHub asks every one to carry.
    fn request(&self, method: reqwest::Method, path: &str, token: &str) -> reqwest::RequestBuilder {
        self.client
            .request(method, format!("{}{path}", self.api))
            .header("authorization", format!("Bearer {token}"))
            .header("accept", "application/vnd.github+json")
            .header("x-github-api-version", "2022-11-28")
            .header("user-agent", "aries-relay")
    }

    /// The token issues are filed with: the account's, or one the app's
    /// installation on the repository is given.
    async fn token(&self) -> Result<String, &'static str> {
        let app = match &self.auth {
            Auth::Token(token) => return Ok(token.clone()),
            Auth::App(app) => app,
        };
        let mut kept = app.token.lock().await;
        if let Some((token, until)) = kept.as_ref()
            && Instant::now() < *until
        {
            return Ok(token.clone());
        }
        let now = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let jwt = app.jwt(now);
        let installation = self
            .json(self.request(
                reqwest::Method::GET,
                &format!("/repos/{}/installation", self.repo),
                &jwt,
            ))
            .await?;
        let id = installation
            .get("id")
            .and_then(Value::as_u64)
            .ok_or("Unreachable")?;
        let given = self
            .json(self.request(
                reqwest::Method::POST,
                &format!("/app/installations/{id}/access_tokens"),
                &jwt,
            ))
            .await?;
        let token = given
            .get("token")
            .and_then(Value::as_str)
            .filter(|t| !t.is_empty())
            .ok_or("Unreachable")?
            .to_owned();
        *kept = Some((token.clone(), Instant::now() + APP_TOKEN_FOR));
        Ok(token)
    }

    /// Forgets the installation's token, after GitHub refused it.
    async fn forget_token(&self) {
        if let Auth::App(app) = &self.auth {
            *app.token.lock().await = None;
        }
    }

    /// What GitHub answered `request`, if it took it.
    async fn json(&self, request: reqwest::RequestBuilder) -> Result<Value, &'static str> {
        let answer = request.send().await.map_err(|e| {
            log::warn!("feedback: GitHub unreachable: {e}");
            "Unreachable"
        })?;
        let status = answer.status();
        let bytes = answer.bytes().await.map_err(|_| "Unreachable")?;
        if !status.is_success() {
            log::warn!(
                "feedback: GitHub answered {status}: {}",
                String::from_utf8_lossy(&bytes)
                    .chars()
                    .take(300)
                    .collect::<String>()
            );
            return Err(if status == reqwest::StatusCode::UNAUTHORIZED {
                "Unauthorized"
            } else {
                "Unreachable"
            });
        }
        serde_json::from_slice(&bytes).map_err(|_| "Unreachable")
    }
}

/// Where attachments are kept, and where they are seen from outside.
struct Files {
    dir: PathBuf,
    /// Up to `/feedback/files`, from `FEEDBACK_FILES_URL`; `None`: the host the app connected to.
    url: Option<String>,
}

/// Where reports are filed, and how many have come.
pub struct Desk {
    github: Option<GitHub>,
    files: Option<Files>,
    from: Mutex<HashMap<IpAddr, Hour>>,
    all: Mutex<Hour>,
}

impl Desk {
    pub fn from_env() -> Self {
        let var = |name: &str| {
            std::env::var(name)
                .ok()
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
        };
        let repo = var("FEEDBACK_REPO").unwrap_or_else(|| "caoxing9/aries".into());
        // An app whose key is there (the service's credential file may be
        // left empty), else a token.
        let key = var("FEEDBACK_GITHUB_APP_KEY_FILE")
            .and_then(|file| std::fs::read_to_string(file).ok())
            .filter(|k| !k.trim().is_empty());
        let app = match (var("FEEDBACK_GITHUB_APP_ID"), key) {
            (Some(id), Some(key)) => match App::new(&id, &key) {
                Ok(app) => Some(app),
                Err(e) => {
                    log::warn!("feedback: GitHub App {id} not used: {e}");
                    None
                }
            },
            _ => None,
        };
        let auth = match (app, var("FEEDBACK_GITHUB_TOKEN")) {
            (Some(app), _) => {
                log::info!("feedback: filing as GitHub App {}", app.id);
                Some(Auth::App(Box::new(app)))
            }
            (None, Some(token)) => Some(Auth::Token(token)),
            (None, None) => {
                log::info!(
                    "feedback: no GitHub App or FEEDBACK_GITHUB_TOKEN: reports are answered NotConfigured"
                );
                None
            }
        };
        let state = var("RELAY_STATE_DIR").unwrap_or_else(|| crate::push::DEFAULT_STATE_DIR.into());
        let url = var("FEEDBACK_FILES_URL");
        // Another API than GitHub's: a test's stand-in.
        let api = var("FEEDBACK_GITHUB_API").unwrap_or_else(|| "https://api.github.com".into());
        Self::with_auth(auth.map(|a| (api, repo, a)))
            .with_files(Path::new(&state).join("feedback"), url)
    }

    /// `github`: the API's base URL, the repository (`owner/name`) and the
    /// token; `None`: not configured. It keeps no attachments until
    /// `with_files`.
    #[cfg(test)]
    pub fn new(github: Option<(String, String, String)>) -> Self {
        Self::with_auth(
            github.map(|(api, repo, token)| (api, repo, Auth::Token(token.trim().to_owned()))),
        )
    }

    /// As [`Desk::new`], filing as a GitHub App.
    #[cfg(test)]
    pub fn as_app(api: String, repo: String, app: App) -> Self {
        Self::with_auth(Some((api, repo, Auth::App(Box::new(app)))))
    }

    fn with_auth(github: Option<(String, String, Auth)>) -> Self {
        let github = github.and_then(|(api, repo, auth)| {
            crate::init_tls();
            let client = match reqwest::Client::builder()
                .timeout(Duration::from_secs(20))
                .build()
            {
                Ok(client) => client,
                Err(error) => {
                    log::warn!("feedback: could not build HTTP client: {error}");
                    return None;
                }
            };
            Some(GitHub {
                api: api.trim_end_matches('/').to_owned(),
                repo,
                auth,
                client,
            })
        });
        Self {
            github,
            files: None,
            from: Mutex::new(HashMap::new()),
            all: Mutex::new(Hour::default()),
        }
    }

    /// Keeps attachments in `dir` (made if missing), seen from outside at
    /// `url` (up to `/feedback/files`) or, without one, at the host the
    /// app connected to. A folder that cannot be made takes none.
    pub fn with_files(mut self, dir: PathBuf, url: Option<String>) -> Self {
        match std::fs::create_dir_all(&dir) {
            Ok(()) => {
                self.files = Some(Files {
                    dir,
                    url: url.map(|u| u.trim().trim_end_matches('/').to_owned()),
                })
            }
            Err(e) => log::warn!("feedback: attachments off: {}: {e}", dir.display()),
        }
        self
    }

    /// Whether a report from `from` is taken now.
    fn allow(&self, from: Option<IpAddr>, now: Instant) -> bool {
        if let Some(ip) = from {
            let mut map = self.from.lock().unwrap();
            // Addresses quiet for an hour are forgotten.
            map.retain(|_, h| h.0.back().is_some_and(|t| now.duration_since(*t) < HOUR));
            if !map.entry(ip).or_default().allow(PER_ADDRESS, now) {
                return false;
            }
        }
        self.all.lock().unwrap().allow(IN_ALL, now)
    }

    /// Where kept files are seen from outside, for an app that connected
    /// to `host`: up to `/feedback/files`.
    fn files_url(&self, host: Option<&str>) -> Option<String> {
        let files = self.files.as_ref()?;
        if let Some(url) = &files.url {
            return Some(url.clone());
        }
        // A host and a port only: it goes into the issue's Markdown.
        let host = host.filter(|h| {
            !h.is_empty()
                && h.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-:[]".contains(&b))
        })?;
        Some(format!("http://{host}/feedback/files"))
    }

    /// Keeps `bytes` (a file of kind `ext`): its name in the folder.
    async fn keep(&self, ext: &str, bytes: &[u8]) -> Option<String> {
        let files = self.files.as_ref()?;
        let name = format!("{:032x}.{ext}", rand::random::<u128>());
        match tokio::fs::write(files.dir.join(&name), bytes).await {
            Ok(()) => Some(name),
            Err(e) => {
                log::warn!("feedback: could not keep an attachment: {e}");
                None
            }
        }
    }

    /// Deletes kept files: a report's, when it was not filed.
    async fn forget(&self, names: &[String]) {
        if let Some(files) = &self.files {
            for name in names {
                let _ = tokio::fs::remove_file(files.dir.join(name)).await;
            }
        }
    }

    /// Deletes the oldest kept files while there are more than `STORE_MAX` bytes.
    async fn prune(&self) {
        let Some(files) = &self.files else { return };
        let dir = files.dir.clone();
        let _ = tokio::task::spawn_blocking(move || prune(&dir, STORE_MAX)).await;
    }

    /// Files `report` with `body`: the issue's page.
    async fn file(&self, report: &Report, body: &str) -> Result<String, &'static str> {
        let gh = self.github.as_ref().ok_or("NotConfigured")?;
        let body =
            format!("{body}\n\n_Filed by Aries's relay for someone without a GitHub account._\n");
        let payload = json!({ "title": report.title, "body": body, "labels": [report.label] });
        let post = |token: &str| {
            gh.request(
                reqwest::Method::POST,
                &format!("/repos/{}/issues", gh.repo),
                token,
            )
            .header("content-type", "application/json")
            .body(payload.to_string())
        };
        let token = gh.token().await.map_err(|_| "Unreachable")?;
        let v = match gh.json(post(&token)).await {
            // An installation token GitHub no longer takes (revoked, or the
            // clock was off): a new one, once.
            Err("Unauthorized") if matches!(gh.auth, Auth::App(_)) => {
                gh.forget_token().await;
                let token = gh.token().await.map_err(|_| "Unreachable")?;
                gh.json(post(&token)).await
            }
            other => other,
        }
        .map_err(|_| "Unreachable")?;
        v.get("html_url")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or("Unreachable")
    }
}

/// Deletes the oldest files of `dir` while they hold more than `max` bytes.
fn prune(dir: &Path, max: u64) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(SystemTime, u64, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let meta = e.metadata().ok().filter(|m| m.is_file())?;
            Some((
                meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                meta.len(),
                e.path(),
            ))
        })
        .collect();
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    files.sort_by_key(|f| f.0);
    for (_, len, path) in files {
        if total <= max {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total -= len;
        }
    }
}

/// One report on a socket from `from`, which connected to `host`: taken,
/// its attachments kept, filed, answered.
pub async fn serve(
    ws: WebSocketStream<TcpStream>,
    from: Option<IpAddr>,
    host: Option<String>,
    desk: Arc<Desk>,
) {
    let (mut sink, mut stream) = ws.split();
    let frame = loop {
        match tokio::time::timeout(WAIT, stream.next()).await {
            Ok(Some(Ok(Message::Text(t)))) => break t.to_string(),
            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => continue,
            _ => return,
        }
    };
    let mut kept = Vec::new();
    let filed = async {
        let report = report_of(&frame)?;
        let url = match report.attachments.is_empty() {
            true => None,
            false if desk.github.is_none() => return Err("NotConfigured"),
            false => Some(desk.files_url(host.as_deref()).ok_or("Unreachable")?),
        };
        if !desk.allow(from, Instant::now()) {
            return Err("RateLimited");
        }
        let mut links = Vec::new();
        for a in &report.attachments {
            let bytes = loop {
                match tokio::time::timeout(FILE_WAIT, stream.next()).await {
                    Ok(Some(Ok(Message::Binary(b)))) => break b,
                    Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => continue,
                    _ => return Err("BadRequest"),
                }
            };
            let Some((ext, _, image)) = kind_of(&bytes).filter(|_| bytes.len() == a.size) else {
                return Err("BadRequest");
            };
            let name = desk.keep(ext, &bytes).await.ok_or("Unreachable")?;
            links.push(Link {
                name: a.name.clone(),
                url: format!("{}/{name}", url.as_deref().unwrap_or_default()),
                image,
            });
            kept.push(name);
        }
        desk.file(&report, &with_attachments(&report.body, &links))
            .await
    }
    .await;
    let answer = match &filed {
        Ok(url) => {
            log::info!(
                "feedback: filed {url}{}",
                if kept.is_empty() {
                    String::new()
                } else {
                    format!(" with {} attachment(s)", kept.len())
                }
            );
            if kept.is_empty() {
                json!({ "type": "filed", "ok": true, "url": url })
            } else {
                desk.prune().await;
                json!({ "type": "filed", "ok": true, "url": url, "attachments": kept.len() })
            }
        }
        Err(why) => {
            desk.forget(&kept).await;
            json!({ "type": "filed", "ok": false, "reason": why })
        }
    };
    let _ = sink.send(Message::Text(answer.to_string().into())).await;
    let _ = sink.close().await;
}

/// Whether a connection asks for a kept file (`GET` or `HEAD
/// /feedback/files/…`) rather than a WebSocket, by its first bytes.
pub async fn wants_file(stream: &TcpStream) -> bool {
    let mut start = [0u8; 21];
    let Ok(n) = stream.peek(&mut start).await else {
        return false;
    };
    let start = &start[..n];
    start.starts_with(b"GET /feedback/files/") || start.starts_with(b"HEAD /feedback/files/")
}

/// Answers one HTTP request for a kept file, then closes: the file (or the
/// `Range` asked for, which players of video need), or 404.
pub async fn serve_file(mut stream: TcpStream, desk: Arc<Desk>) {
    let mut head = Vec::new();
    let read = async {
        let mut chunk = [0u8; 1024];
        while !head.windows(4).any(|w| w == b"\r\n\r\n") && head.len() < 8192 {
            let n = stream.read(&mut chunk).await.ok()?;
            if n == 0 {
                return None;
            }
            head.extend_from_slice(&chunk[..n]);
        }
        Some(())
    };
    if tokio::time::timeout(Duration::from_secs(10), read)
        .await
        .ok()
        .flatten()
        .is_none()
    {
        return;
    }
    let head = String::from_utf8_lossy(&head).into_owned();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or_default().split(' ');
    let (method, path) = (
        first.next().unwrap_or_default(),
        first.next().unwrap_or_default(),
    );
    let range = lines.find_map(|l| {
        l.split_once(':')
            .filter(|(k, _)| k.eq_ignore_ascii_case("range"))
            .map(|(_, v)| v.trim().to_owned())
    });
    let name = path
        .split('?')
        .next()
        .unwrap_or_default()
        .strip_prefix("/feedback/files/")
        .unwrap_or_default();
    let opened = match &desk.files {
        Some(files) if kept_name(name) => tokio::fs::File::open(files.dir.join(name)).await.ok(),
        _ => None,
    };
    let Some(mut file) = opened else {
        let _ = stream
            .write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
            .await;
        return;
    };
    let Ok(meta) = file.metadata().await else {
        let _ = stream
            .write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
            .await;
        return;
    };
    let len = meta.len() as usize;
    let (status, from, to) = match range.as_deref().and_then(|r| byte_range(r, len)) {
        Some((from, to)) => ("206 Partial Content", from, to),
        None => ("200 OK", 0, len.saturating_sub(1)),
    };
    let part_len = if len == 0 { 0 } else { to - from + 1 };
    let mut answer = format!(
        "HTTP/1.1 {status}\r\ncontent-type: {}\r\ncontent-length: {}\r\naccept-ranges: bytes\r\n\
         cache-control: public, max-age=31536000, immutable\r\nx-content-type-options: nosniff\r\n\
         content-security-policy: default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox\r\n\
         connection: close\r\n",
        type_of(name.rsplit('.').next().unwrap_or_default()),
        part_len
    );
    if status.starts_with("206") {
        answer += &format!("content-range: bytes {from}-{to}/{len}\r\n");
    }
    answer += "\r\n";
    let _ = stream.write_all(answer.as_bytes()).await;
    if method == "GET" && part_len > 0 {
        use tokio::io::{AsyncReadExt, AsyncSeekExt};
        if from == 0
            || file
                .seek(std::io::SeekFrom::Start(from as u64))
                .await
                .is_ok()
        {
            let mut limited = file.take(part_len as u64);
            let _ = tokio::io::copy(&mut limited, &mut stream).await;
        }
    }
    let _ = stream.shutdown().await;
}

/// `bytes=FROM-TO` (or `FROM-`, or `-LAST`) in a file of `len` bytes: the
/// first and last byte, when it is one range inside it.
fn byte_range(header: &str, len: usize) -> Option<(usize, usize)> {
    let (from, to) = header.strip_prefix("bytes=")?.split_once('-')?;
    let (from, to) = (from.trim(), to.trim());
    if len == 0 || to.contains(',') {
        return None;
    }
    let (from, to) = match (from.is_empty(), to.is_empty()) {
        (true, false) => (len.saturating_sub(to.parse::<usize>().ok()?), len - 1),
        (false, true) => (from.parse().ok()?, len - 1),
        (false, false) => (from.parse().ok()?, to.parse::<usize>().ok()?.min(len - 1)),
        (true, true) => return None,
    };
    (from <= to && from < len).then_some((from, to))
}

#[cfg(test)]
mod tests {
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
        let (api, seen) =
            github_by(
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
        let (api, seen) =
            github_by(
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
}
