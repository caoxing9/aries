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
mod tests;
