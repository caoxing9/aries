//! Agents lent to another computer: a conversation whose agent runs here,
//! with this computer's sign-in, and works on a folder of the computer that
//! asked, which stays there.
//!
//! The one who asks (the desktop app of a computer paired only for this,
//! [`crate::lens`]) opens a place for the folder (`borrow/open`): an empty
//! folder here, `<home>/borrowed/<id>/<name>`, that its conversation runs
//! in, and that is its own (`<id>.owner`). It then serves the folder over
//! its own connection (`borrow/serve`): a session whose folder is such a
//! place is given the `aries_folder` MCP server (`aries mcp-folder`), each
//! call of which goes back over that connection (`borrow.call`) and is
//! answered with `borrow/result`.
//!
//! What a call may do is the other computer's to decide: it keeps to the
//! folder, and asks its user before the network or a secret is used. Nothing of the folder is
//! kept here but what the conversation says of it.
//!
//! Nor does the agent have anything of this computer: Claude Code starts
//! with a list of its own tools that touch no file, no shell and no page,
//! and none of the user's settings, instructions, skills, hooks or MCP
//! servers ([`claude_args`]).

use crate::{
    host::{Shared, envelope},
    provider::{self, Start},
};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::sync::oneshot;

/// The MCP server's name in every agent.
pub const SERVER: &str = "aries_folder";
/// A command may wait for its user, and then run: the longest a call takes.
pub const LIMIT: Duration = Duration::from_secs(20 * 60);
/// The largest answer handed to an agent.
const LARGEST: usize = 400_000;

const TOOLS: [&str; 6] = [
    "folder_list",
    "folder_read",
    "folder_search",
    "folder_write",
    "folder_edit",
    "folder_run",
];

/// The one kind of agent that can be kept to such a folder: the others'
/// shell works on this computer.
pub const FAMILY: &str = "claude";

/// Claude Code's own tools it has there: none reaches this computer.
const OWN_TOOLS: &str = "WebSearch,TodoWrite,TaskCreate,TaskUpdate,TaskList,TaskGet,AskUserQuestion,EnterPlanMode,ExitPlanMode";

/// Refused besides: a file named in a message (`@/path`) is read by Claude
/// Code itself, with no tool, unless reading is denied.
const DENIED: [&str; 7] = [
    "Read",
    "Edit",
    "Write",
    "NotebookEdit",
    "Bash",
    "Glob",
    "Grep",
];

/// Why this computer's own files and shell are not for such a session.
pub const NOT_HERE: &str = "This conversation works on a folder of another computer: use the aries_folder tools (folder_list, folder_read, folder_search, folder_write, folder_edit, folder_run) instead of this computer's own files and shell.";

type Send = Box<dyn Fn(Value) -> bool>;

struct Call {
    connection: String,
    answer: oneshot::Sender<Result<String, String>>,
}

#[derive(Default)]
struct Lent {
    /// Who serves each borrowed folder now, by the folder's id.
    served: HashMap<String, (String, std::rc::Rc<Send>)>,
    calls: HashMap<String, Call>,
    /// The paired computer each place is of, once read.
    owners: HashMap<String, String>,
}

thread_local! {
    static LENT: RefCell<Lent> = RefCell::default();
}

/// A client's connection: with `lent`, that of a computer paired only for
/// the agents here. The folders it serves go with it, and what was asked of
/// them is answered.
pub struct Connection(String, Option<String>);

impl Connection {
    pub fn new(lent: Option<String>) -> Self {
        Self(crate::state::id(), lent)
    }

    /// The paired computer (its id at the bridge) this one is of, if it is
    /// paired only for the agents here.
    pub fn lent(&self) -> Option<&str> {
        self.1.as_deref()
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        LENT.with_borrow_mut(|lent| {
            lent.served
                .retain(|_, (connection, _)| *connection != self.0);
            // Those waiting hear that their answer will not come.
            lent.calls.retain(|_, call| call.connection != self.0);
        });
    }
}

fn root(home: &Path) -> PathBuf {
    home.join("borrowed")
}

fn is_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The place a folder is, by its path alone (`…/borrowed/<id>/…`): for what
/// is listed, not for what is allowed.
pub fn place_in(directory: &str) -> Option<String> {
    let (_, rest) = directory.rsplit_once("borrowed")?;
    let id = rest.strip_prefix(['/', '\\'])?.split(['/', '\\']).next()?;
    is_id(id).then(|| id.to_owned())
}

/// Whether a conversation is another computer's, its agent lent to it.
pub fn is_lent(agent: &Value) -> bool {
    agent["cwd"].as_str().and_then(place_in).is_some()
}

/// The paired computer place `id` is of.
pub fn owner(home: &Path, id: &str) -> Option<String> {
    if !is_id(id) {
        return None;
    }
    if let Some(owner) = LENT.with_borrow(|lent| lent.owners.get(id).cloned()) {
        return Some(owner);
    }
    let owner = fs::read_to_string(root(home).join(format!("{id}.owner"))).ok()?;
    LENT.with_borrow_mut(|lent| lent.owners.insert(id.to_owned(), owner.clone()));
    Some(owner)
}

/// The borrowed folder a conversation in `cwd` works on, if it is one's place.
pub fn of_cwd(home: &Path, cwd: &str) -> Option<String> {
    place_in(cwd)?;
    let (cwd, root) = (Path::new(cwd), root(home));
    // One that climbs out of a place is none.
    if cwd
        .components()
        .any(|c| c == std::path::Component::ParentDir)
    {
        return None;
    }
    // The home may be named through a link, and the folder by where it is.
    let rest = cwd
        .strip_prefix(&root)
        .ok()
        .or_else(|| cwd.strip_prefix(root.canonicalize().ok()?).ok())?;
    let id = rest.components().next()?.as_os_str().to_str()?;
    is_id(id).then(|| id.to_owned())
}

/// `name` as the name of a folder.
fn folder_name(name: &str) -> String {
    let name: String = name
        .trim()
        .chars()
        .map(|c| {
            if c.is_control() || r#"/\:*?"<>|"#.contains(c) {
                '-'
            } else {
                c
            }
        })
        .take(80)
        .collect();
    match name.trim_matches(['.', ' ']) {
        "" => "folder".to_owned(),
        name => name.to_owned(),
    }
}

/// This conversation's key to its folder (`ARIES_FOLDER_TOKEN`).
pub fn ensure_token(agent: &mut Value) -> String {
    if let Some(token) = agent["folderToken"].as_str().filter(|t| !t.is_empty()) {
        return token.to_owned();
    }
    let token = crate::state::id();
    agent["folderToken"] = json!(token);
    token
}

/// `borrow/open`, `borrow/serve` and `borrow/result`, from the computer
/// whose folder it is, paired for this; `None`: nothing to answer.
pub fn handle(
    home: &Path,
    request: &Value,
    connection: &Connection,
    send: impl Fn(Value) -> bool + 'static,
) -> Option<Result<Value, String>> {
    let Some(owner_id) = connection.lent() else {
        return Some(Err("Not paired for using the agents here".into()));
    };
    match request["type"].as_str().unwrap_or_default() {
        "borrow/open" => {
            let id = crate::state::id().replace('-', "");
            let cwd = root(home)
                .join(&id)
                .join(folder_name(request["name"].as_str().unwrap_or_default()));
            if let Err(error) = fs::create_dir_all(&cwd)
                .and_then(|()| fs::write(root(home).join(format!("{id}.owner")), owner_id))
            {
                return Some(Err(error.to_string()));
            }
            Some(Ok(envelope(
                "borrow/open/response",
                json!({"requestId": request["requestId"], "id": id, "cwd": cwd}),
            )))
        }
        // All it serves now: what it served before and does not name goes.
        "borrow/serve" => {
            let send: std::rc::Rc<Send> = std::rc::Rc::new(Box::new(send));
            let ids: Vec<&str> = request["ids"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter(|id| owner(home, id).as_deref() == Some(owner_id))
                .collect();
            LENT.with_borrow_mut(|lent| {
                lent.served.retain(|_, (by, _)| *by != connection.0);
                for id in &ids {
                    lent.served
                        .insert((*id).to_owned(), (connection.0.clone(), send.clone()));
                }
            });
            Some(Ok(envelope(
                "borrow/serve/response",
                json!({"requestId": request["requestId"], "ids": ids}),
            )))
        }
        "borrow/result" => {
            let id = request["callId"].as_str().unwrap_or_default();
            let call = LENT.with_borrow_mut(|lent| {
                // Only from the one it was asked of.
                lent.calls
                    .get(id)
                    .is_some_and(|call| call.connection == connection.0)
                    .then(|| lent.calls.remove(id))
                    .flatten()
            });
            if let Some(call) = call {
                let _ = call.answer.send(match request["error"].as_str() {
                    Some(error) => Err(error.to_owned()),
                    None => Ok(request["text"].as_str().unwrap_or_default().to_owned()),
                });
            }
            None
        }
        _ => Some(Err("Unknown request".into())),
    }
}

/// A call given up (the agent was stopped): said to the one it was asked of.
struct Asked {
    id: String,
    folder: String,
}

impl Drop for Asked {
    fn drop(&mut self) {
        let send = LENT.with_borrow_mut(|lent| {
            lent.calls.remove(&self.id)?;
            lent.served.get(&self.folder).map(|(_, send)| send.clone())
        });
        if let Some(send) = send {
            send(envelope("borrow.cancel", json!({"callId": self.id})));
        }
    }
}

/// `borrow/agent/call`: a tool call of the conversation `token` is, answered
/// by the computer whose folder it is.
pub async fn call(shared: &Shared, request: &Value) -> Result<Value, String> {
    let token = request["token"].as_str().unwrap_or_default();
    let (folder, agent, title) = {
        let host = shared.borrow();
        let (id, agent) = host
            .state
            .agents
            .iter()
            .find(|(_, agent)| {
                !token.is_empty()
                    && agent["archivedAt"].is_null()
                    && agent["folderToken"].as_str() == Some(token)
            })
            .ok_or("Unknown conversation")?;
        let folder = of_cwd(&host.home, agent["cwd"].as_str().unwrap_or_default())
            .ok_or("This conversation has no folder of another computer")?;
        (folder, id.clone(), agent["title"].clone())
    };
    let tool = request["tool"]
        .as_str()
        .filter(|tool| TOOLS.contains(tool))
        .ok_or("Unknown tool")?;
    let id = crate::state::id();
    let (answer, answered) = oneshot::channel();
    let send = LENT
        .with_borrow_mut(|lent| {
            let (connection, send) = lent.served.get(&folder)?;
            let call = Call {
                connection: connection.clone(),
                answer,
            };
            let send = send.clone();
            lent.calls.insert(id.clone(), call);
            Some(send)
        })
        .ok_or("The computer this folder is on is not connected. Tell the user to open Aries there, and stop until they say it is.")?;
    let _asked = Asked {
        id: id.clone(),
        folder: folder.clone(),
    };
    send(envelope(
        "borrow.call",
        json!({"callId": id, "id": folder, "agentId": agent, "title": title,
            "tool": tool, "args": request["args"]}),
    ));
    let text = tokio::time::timeout(LIMIT, answered)
        .await
        .map_err(|_| "The computer this folder is on did not answer in time")?
        .map_err(|_| "The computer this folder is on went away before it answered; what was asked may have been done")??;
    let text = if text.len() > LARGEST {
        format!("{}\n…(cut)", &text[..text.floor_char_boundary(LARGEST)])
    } else {
        text
    };
    Ok(envelope(
        "borrow/agent/call/response",
        json!({"requestId": request["requestId"], "text": text}),
    ))
}

// ---------------------------------------------------------------------------
// What the agent is given

/// What a session working on such a folder is told.
pub fn hint(cwd: &str) -> String {
    let name = Path::new(cwd)
        .file_name()
        .unwrap_or_default()
        .to_string_lossy();
    format!(
        "This conversation works on the folder \"{name}\", which is on the user's own computer, not on the one you run on. \
         Reach it only through the aries_folder tools: folder_list, folder_read, folder_search, folder_write, folder_edit, and folder_run for commands, which run on the user's computer, in that folder. \
         Paths are relative to the folder. Your working directory here is an empty placeholder: do not read, write or run anything in it with your own file tools or shell. \
         Before you start, read AGENTS.md or CLAUDE.md at the top of the folder when there is one, and follow it as the project's instructions. \
         The user may be asked before a command runs; one they refuse is not to be tried another way."
    )
}

fn mcp_tools() -> Value {
    let path = json!({"type": "string", "description": "Relative to the folder"});
    json!([
        {
            "name": "folder_list",
            "description": "List the project's files on the user's computer, folders first.",
            "inputSchema": {"type": "object", "properties": {
                "path": path, "depth": {"type": "integer"}
            }},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "folder_read",
            "description": "Read a text file of the project, its lines numbered.",
            "inputSchema": {"type": "object", "properties": {
                "path": path, "offset": {"type": "integer", "description": "First line, from 1"}, "limit": {"type": "integer"}
            }, "required": ["path"]},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "folder_search",
            "description": "Find lines holding this exact text (not a pattern) in the project's files.",
            "inputSchema": {"type": "object", "properties": {
                "text": {"type": "string"}, "path": path, "ignoreCase": {"type": "boolean"}
            }, "required": ["text"]},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "folder_write",
            "description": "Write a whole file of the project, made when it is not there.",
            "inputSchema": {"type": "object", "properties": {
                "path": path, "content": {"type": "string"}
            }, "required": ["path", "content"]}
        },
        {
            "name": "folder_edit",
            "description": "Replace exact text in a file of the project; it must be there once, unless all is true.",
            "inputSchema": {"type": "object", "properties": {
                "path": path, "old": {"type": "string"}, "new": {"type": "string"}, "all": {"type": "boolean"}
            }, "required": ["path", "old", "new"]}
        },
        {
            "name": "folder_run",
            "description": "Run a shell command in the project, on the user's computer. It can change only the project, and runs without asking the user unless network or secrets is true: network for any connection or server, also on that computer itself; secrets to read files such as .env. git push and git fetch have the user's sign-in when run alone, as a command of their own; the user is asked. outside runs it as the user themselves would, with all their files, sign-ins (gh, ssh) and apps: only where they trust this computer fully, and they are asked.",
            "inputSchema": {"type": "object", "properties": {
                "command": {"type": "string"}, "path": path,
                "network": {"type": "boolean"}, "secrets": {"type": "boolean"}, "outside": {"type": "boolean"}, "timeout": {"type": "integer", "description": "Seconds; 120 unless said, 600 at most"}
            }, "required": ["command"]}
        }
    ])
}

/// `aries mcp-folder`: a stdio MCP server whose calls the service passes on.
/// Several at once, as a command may wait for the user while files are read.
pub async fn run_mcp_stdio(home: &Path) -> Result<(), Box<dyn std::error::Error>> {
    tokio::task::LocalSet::new().run_until(serve(home)).await
}

async fn serve(home: &Path) -> Result<(), Box<dyn std::error::Error>> {
    use std::io::Write;
    let token = std::env::var("ARIES_FOLDER_TOKEN").unwrap_or_default();
    let (lines, mut incoming) = tokio::sync::mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lines() {
            let Ok(line) = line else { break };
            if lines.send(line).is_err() {
                break;
            }
        }
    });
    fn say(id: &Value, result: Result<Value, Value>) {
        let said = match result {
            Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
            Err(error) => json!({"jsonrpc": "2.0", "id": id, "error": error}),
        };
        let mut out = std::io::stdout().lock();
        let _ = writeln!(out, "{said}").and_then(|()| out.flush());
    }
    let mut running = HashMap::<String, tokio::task::JoinHandle<()>>::new();
    while let Some(line) = incoming.recv().await {
        let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        let method = msg["method"].as_str().unwrap_or_default();
        if method == "notifications/cancelled" {
            // Its connection to the service goes with it, which says so.
            if let Some(task) = running.remove(&msg["params"]["requestId"].to_string()) {
                task.abort();
            }
            continue;
        }
        let Some(id) = msg.get("id").cloned() else {
            continue;
        };
        match method {
            "initialize" => say(
                &id,
                Ok(json!({
                    "protocolVersion": msg["params"]["protocolVersion"].as_str().unwrap_or("2024-11-05"),
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "aries-folder", "version": env!("CARGO_PKG_VERSION")},
                    "instructions": "The project this conversation works on, which is on the user's own computer: its files are read and changed, and its commands run, through these tools alone."
                })),
            ),
            "ping" => say(&id, Ok(json!({}))),
            "tools/list" => say(&id, Ok(json!({"tools": mcp_tools()}))),
            "tools/call" => {
                let request = json!({
                    "type": "borrow/agent/call",
                    "token": token,
                    "tool": msg["params"]["name"],
                    "args": msg["params"]["arguments"],
                });
                running.retain(|_, task| !task.is_finished());
                let (home, key) = (home.to_owned(), id.to_string());
                let task = tokio::task::spawn_local(async move {
                    let content = |text: &str| json!([{"type": "text", "text": text}]);
                    let result = match crate::request_service(&home, request).await {
                        Ok(answer) => {
                            json!({"content": content(answer["text"].as_str().unwrap_or_default())})
                        }
                        Err(error) => {
                            json!({"isError": true, "content": content(&error.to_string())})
                        }
                    };
                    say(&id, Ok(result));
                });
                running.insert(key, task);
            }
            method => say(
                &id,
                Err(json!({"code": -32601, "message": format!("Method not found: {method}")})),
            ),
        }
    }
    Ok(())
}

/// How Claude Code is started on such a place: with the folder's tools and
/// those of its own that touch nothing here, and with nothing of the user's
/// (instructions, settings, hooks, skills, plugins, MCP servers) but how it
/// signs in, which their settings may hold.
pub fn claude_args(start: &Start) -> Vec<String> {
    let Some(home) = start.orchestration.aries_home.as_deref() else {
        return Vec::new();
    };
    let servers = json!({"mcpServers": {SERVER: {
        "command": provider::aries_bin(home).display().to_string(),
        "args": ["mcp-folder", "--home", home.display().to_string()],
        // These are the only file tools it has here, so they are there from
        // its first turn, not behind a tool search.
        "alwaysLoad": true,
    }}});
    let mut settings = crate::models::claude_sign_in(&start.settings);
    settings["permissions"] = json!({"deny": DENIED});
    let mut args = vec![
        "--tools".to_owned(),
        OWN_TOOLS.to_owned(),
        "--strict-mcp-config".to_owned(),
        "--mcp-config".to_owned(),
        servers.to_string(),
        "--setting-sources".to_owned(),
        String::new(),
        "--disable-slash-commands".to_owned(),
    ];
    // By a file only its user reads, as it may hold a key: a command line is
    // anyone's to see. Not written, the denials alone are given.
    let kept = of_cwd(home, &start.cwd).map(|id| format!("{id}.settings.json"));
    let kept = kept.filter(|name| {
        crate::state::write(&root(home), name, settings.to_string().as_bytes()).is_ok()
    });
    args.extend([
        "--settings".to_owned(),
        match kept {
            Some(name) => root(home).join(name).display().to_string(),
            None => json!({"permissions": {"deny": DENIED}}).to_string(),
        },
    ]);
    args
}

/// Whether a tool an agent asks to use is one of `aries_folder`'s, however
/// its provider names an MCP server's tool. A bare name is not.
pub fn is_folder_tool(name: &str) -> bool {
    TOOLS
        .iter()
        .find_map(|tool| name.strip_suffix(tool))
        .is_some_and(|server| server.contains(SERVER))
}

/// A call of one of them as the conversation shows it: as the agent's own tool
/// that does the same; `None`, it is not one of them.
pub fn detail(name: &str, input: &Value) -> Option<Value> {
    if !is_folder_tool(name) {
        return None;
    }
    let tool = TOOLS.iter().find(|tool| name.ends_with(**tool))?;
    let (own, input) = match *tool {
        "folder_run" => ("Bash", json!({"command": input["command"]})),
        "folder_read" => (
            "Read",
            json!({"file_path": input["path"], "offset": input["offset"], "limit": input["limit"]}),
        ),
        "folder_write" => (
            "Write",
            json!({"file_path": input["path"], "content": input["content"]}),
        ),
        "folder_edit" => (
            "Edit",
            json!({"file_path": input["path"], "old_string": input["old"], "new_string": input["new"]}),
        ),
        "folder_search" => ("Grep", json!({"pattern": input["text"]})),
        _ => (
            "Glob",
            json!({"pattern": input["path"].as_str().unwrap_or(".")}),
        ),
    };
    Some(provider::ops::transcript::claude_detail(own, &input))
}

/// Whether it is one that changes nothing.
pub fn is_reading_tool(name: &str) -> bool {
    is_folder_tool(name)
        && ["folder_list", "folder_read", "folder_search"]
            .iter()
            .any(|tool| name.ends_with(tool))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::rc::Rc;

    fn open(home: &Path, connection: &Connection, name: &str) -> (String, String) {
        let reply = handle(
            home,
            &json!({"type":"borrow/open","requestId":"1","name":name}),
            connection,
            |_| true,
        )
        .unwrap()
        .unwrap();
        let said = &reply["message"]["payload"];
        (
            said["id"].as_str().unwrap().to_owned(),
            said["cwd"].as_str().unwrap().to_owned(),
        )
    }

    #[test]
    fn a_place_is_made_inside_the_home_whatever_the_name() {
        let home = tempfile::tempdir().unwrap();
        let connection = Connection::new(Some("studio".into()));
        for name in ["web", "../../etc", "..", "", "a/b", "设计 稿"] {
            let (id, cwd) = open(home.path(), &connection, name);
            let place = Path::new(&cwd);
            assert!(place.is_dir(), "{name}");
            assert_eq!(place.parent().unwrap(), root(home.path()).join(&id));
            assert_eq!(of_cwd(home.path(), &cwd), Some(id));
        }
        assert_eq!(of_cwd(home.path(), "/tmp"), None);
        let other = root(home.path()).join("not-an-id/x");
        assert_eq!(of_cwd(home.path(), other.to_str().unwrap()), None);
    }

    #[test]
    fn only_the_one_asked_answers_and_its_leaving_ends_the_wait() {
        let home = tempfile::tempdir().unwrap();
        let (mine, other) = (
            Connection::new(Some("studio".into())),
            Connection::new(Some("studio".into())),
        );
        let ask = |by: &str| {
            let (answer, answered) = oneshot::channel();
            LENT.with_borrow_mut(|lent| {
                lent.calls.insert(
                    "call".into(),
                    Call {
                        connection: by.to_owned(),
                        answer,
                    },
                )
            });
            answered
        };
        let result = json!({"type":"borrow/result","callId":"call","text":"hello"});
        let mut answered = ask(&mine.0);
        assert!(handle(home.path(), &result, &other, |_| true).is_none());
        assert!(answered.try_recv().is_err());
        assert!(handle(home.path(), &result, &mine, |_| true).is_none());
        assert_eq!(answered.try_recv().unwrap(), Ok("hello".into()));

        let mut answered = ask(&mine.0);
        drop(mine);
        assert_eq!(
            answered.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        );
    }

    #[test]
    fn a_call_given_up_is_said_to_the_one_asked() {
        let home = tempfile::tempdir().unwrap();
        let mine = Connection::new(Some("studio".into()));
        let (id, _) = open(home.path(), &mine, "web");
        let said = Rc::new(RefCell::new(Vec::new()));
        let heard = said.clone();
        handle(
            home.path(),
            &json!({"type":"borrow/serve","ids":[id, "nonsense"]}),
            &mine,
            move |v| {
                heard.borrow_mut().push(v);
                true
            },
        );
        let (answer, _answered) = oneshot::channel();
        LENT.with_borrow_mut(|lent| {
            assert_eq!(lent.served.len(), 1);
            lent.calls.insert(
                "c2".into(),
                Call {
                    connection: mine.0.clone(),
                    answer,
                },
            )
        });
        drop(Asked {
            id: "c2".into(),
            folder: id,
        });
        assert_eq!(said.borrow()[0]["message"]["type"], "borrow.cancel");
        drop(mine);
        LENT.with_borrow(|lent| assert!(lent.served.is_empty()));
    }

    #[test]
    fn its_tools_are_told_from_others_of_the_same_name() {
        for name in [
            "mcp__aries_folder__folder_run",
            "mcp__aries_folder__folder_read",
            "aries_folder.folder_edit",
        ] {
            assert!(is_folder_tool(name), "{name}");
        }
        for name in [
            "folder_run",
            "mcp__other__folder_run",
            "aries_folder",
            "Bash",
        ] {
            assert!(!is_folder_tool(name), "{name}");
        }
    }
}
