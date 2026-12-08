//! Environment variables every agent gets, whatever its provider.
//!
//! Kept in `env.json` of the service's home (owner-only, as every file
//! the service writes), apart from `config.json`, which clients read
//! whole. Each is a name and a value; the value may be a 1Password
//! secret reference (`op://vault/item/field`), read with the `op` CLI
//! when an agent starts and kept in memory after, so a conversation
//! started from the phone later needs no unlock at the Mac. One marked
//! secret is never told to a client: it is said to be set, and a client
//! may set it again but not read it.
//!
//! Each reaches the agent's process (and so the commands it runs) as an
//! environment variable, and the agent is told their names and to use
//! them by name, not print them.

use crate::host::envelope;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    process::Stdio,
    rc::Rc,
    time::Duration,
};

const FILE: &str = "env.json";

/// Variables by name: (name, value or reference).
pub type Vars = Vec<(String, String)>;

/// 1Password references by name: (name, reference, the account it is
/// in). The same vault and item may be in two accounts, so each keeps the
/// account it was picked from; one typed by hand is read from the
/// default account.
pub type References = Vec<(String, String, Option<String>)>;

/// How long a read from 1Password may take: long enough to reach for
/// the fingerprint reader, short enough not to hold an agent for long.
const READ_TIMEOUT: Duration = Duration::from_secs(45);

thread_local! {
    /// Values read from 1Password, by account and reference.
    static CACHE: RefCell<HashMap<String, String>> = RefCell::new(HashMap::new());
    /// One read from 1Password at a time: two agents starting together
    /// ask for one unlock, not two.
    static READING: Rc<tokio::sync::Mutex<()>> = Rc::new(tokio::sync::Mutex::new(()));
}

fn read_store(home: &Path) -> io::Result<Value> {
    match fs::read(home.join(FILE)) {
        Ok(bytes) => {
            let mut store: Value = serde_json::from_slice(&bytes)?;
            if !store["vars"].is_array() {
                store["vars"] = json!([]);
            }
            Ok(store)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(json!({"vars":[]})),
        Err(error) => Err(error),
    }
}

fn write_store(home: &Path, store: &Value) -> io::Result<()> {
    crate::state::write(home, FILE, &serde_json::to_vec_pretty(store)?)
}

/// Whether `value` is a 1Password secret reference.
pub fn is_reference(value: &str) -> bool {
    value.starts_with("op://") && value.len() <= 1024 && !value.contains(['\n', '\r', '{', '}'])
}

/// Why `name` may not be set here, if it may not: what the service, the
/// system or a provider's sign-in owns is theirs.
pub fn refused(name: &str) -> Option<&'static str> {
    let shaped = name
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        && name.len() <= 128;
    if !shaped {
        return Some("A name is letters, digits and underscores, not starting with a digit");
    }
    let upper = name.to_ascii_uppercase();
    let system = [
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "SHELL",
        "TMPDIR",
        "PWD",
        "TERM",
        "LANG",
        "CLAUDE_CONFIG_DIR",
        "CODEX_HOME",
        "GEMINI_HOME",
        "GEMINI_CLI_HOME",
        "USERPROFILE",
    ];
    if system.contains(&upper.as_str())
        || ["ARIES_", "LD_", "DYLD_", "LC_"]
            .iter()
            .any(|prefix| upper.starts_with(prefix))
    {
        return Some("This name belongs to the system or to Aries");
    }
    if crate::env::foreign(&upper) {
        return Some(
            "This name decides which account an agent signs in to; set it in the provider's settings",
        );
    }
    None
}

/// The variables as a client is shown them: a secret's value never, a
/// 1Password reference always (it is where the value is, not the value).
fn shown(store: &Value) -> Value {
    let vars: Vec<Value> = store["vars"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|var| {
            let value = var["value"].as_str().unwrap_or_default();
            let secret = var["secret"] == true;
            let reference = is_reference(value);
            json!({
                "name": var["name"],
                "secret": secret,
                "source": if reference { "1password" } else { "value" },
                "value": if secret && !reference { Value::Null } else { json!(value) },
                "set": !value.is_empty(),
                "account": var["account"],
            })
        })
        .collect();
    json!({"vars":vars,"onePasswordAccount":store["onePasswordAccount"]})
}

fn cache_key(account: Option<&str>, reference: &str) -> String {
    format!("{}\n{reference}", account.unwrap_or_default())
}

fn forget(account: Option<&str>, value: &str) {
    if is_reference(value) {
        CACHE.with(|cache| cache.borrow_mut().remove(&cache_key(account, value)));
    }
}

/// The account `var` is read from: its own, else the default.
fn account_for(store: &Value, var: &Value) -> Option<String> {
    var["account"]
        .as_str()
        .filter(|account| !account.is_empty())
        .map(str::to_owned)
        .or_else(|| account_of(store))
}

/// An account a client names: an id or address op takes, never a flag.
fn account_given(value: &Value) -> Result<Option<String>, String> {
    let account = value.as_str().map(str::trim).unwrap_or_default();
    if account.starts_with('-') || account.contains(char::is_whitespace) {
        return Err("A 1Password account is its sign-in address or ID".into());
    }
    Ok(Some(account.to_owned()).filter(|account| !account.is_empty()))
}

/// The default account: references typed by hand are read from it, and
/// the picker opens on it.
fn account_of(store: &Value) -> Option<String> {
    store["onePasswordAccount"]
        .as_str()
        .map(str::trim)
        .filter(|account| !account.is_empty())
        .map(str::to_owned)
}

/// Sets one: `name`, and `value` unless it is left out (a secret kept as
/// it is while its name or kind changes). `previous` renames. `account`
/// is the 1Password account a reference is in; left out with the value,
/// it stays as it was.
fn set(home: &Path, request: &Value) -> Result<(), String> {
    let name = request["name"].as_str().map(str::trim).unwrap_or_default();
    if let Some(why) = refused(name) {
        return Err(format!("{name}: {why}"));
    }
    let given_account = account_given(&request["account"])?;
    let previous = request["previous"].as_str().unwrap_or(name);
    let mut store = read_store(home).map_err(|error| error.to_string())?;
    let before = store["vars"]
        .as_array()
        .and_then(|vars| vars.iter().find(|var| var["name"] == previous))
        .map(|var| (account_for(&store, var), var["account"].clone()));
    let vars = store["vars"].as_array_mut().expect("an array");
    if previous != name && vars.iter().any(|var| var["name"] == name) {
        return Err(format!("{name} is already set"));
    }
    let at = vars.iter().position(|var| var["name"] == previous);
    let value = match (request["value"].as_str(), at) {
        (Some(value), _) => value.to_owned(),
        (None, Some(at)) => vars[at]["value"].as_str().unwrap_or_default().to_owned(),
        (None, None) => return Err(format!("{name} needs a value")),
    };
    if value.contains('\0') {
        return Err("A value cannot hold a NUL character".into());
    }
    if value.starts_with("op://") && !is_reference(&value) {
        return Err("Use a 1Password reference like op://vault/item/field".into());
    }
    let mut entry = json!({"name":name,"value":value,"secret":request["secret"] == true});
    let account = if request.get("account").is_none() && request["value"].is_null() {
        before
            .as_ref()
            .map(|(_, own)| own.clone())
            .unwrap_or_default()
    } else {
        json!(given_account)
    };
    if is_reference(&value) && !account.is_null() {
        entry["account"] = account;
    }
    match at {
        Some(at) => {
            forget(
                before.and_then(|(read_from, _)| read_from).as_deref(),
                vars[at]["value"].as_str().unwrap_or_default(),
            );
            vars[at] = entry;
        }
        None => vars.push(entry),
    }
    write_store(home, &store).map_err(|error| error.to_string())
}

fn remove(home: &Path, name: &str) -> Result<(), String> {
    let mut store = read_store(home).map_err(|error| error.to_string())?;
    let read_from = store["vars"]
        .as_array()
        .and_then(|vars| vars.iter().find(|var| var["name"] == name))
        .map(|var| account_for(&store, var));
    let vars = store["vars"].as_array_mut().expect("an array");
    if let Some(at) = vars.iter().position(|var| var["name"] == name) {
        forget(
            read_from.flatten().as_deref(),
            vars[at]["value"].as_str().unwrap_or_default(),
        );
        vars.remove(at);
    }
    write_store(home, &store).map_err(|error| error.to_string())
}

/// What every agent gets: those with a value now, and the 1Password
/// references to read, each with the account it is read from.
pub fn for_agents(home: &Path) -> (Vars, References) {
    let store = read_store(home).unwrap_or_else(|error| {
        eprintln!("Reading {FILE}: {error}");
        json!({"vars":[]})
    });
    let (mut plain, mut references) = (Vec::new(), Vec::new());
    for var in store["vars"].as_array().into_iter().flatten() {
        let (Some(name), Some(value)) = (var["name"].as_str(), var["value"].as_str()) else {
            continue;
        };
        if refused(name).is_some() || value.is_empty() {
            continue;
        }
        if is_reference(value) {
            references.push((name.to_owned(), value.to_owned(), account_for(&store, var)))
        } else {
            plain.push((name.to_owned(), value.to_owned()))
        }
    }
    (plain, references)
}

/// What the agent is told of them: their names, and how to use them.
pub fn hint(names: &[&str]) -> Option<String> {
    if names.is_empty() {
        return None;
    }
    Some(format!(
        "These environment variables are set for you by the user: {}. \
Use them by name (for example `$NAME` in a shell command, or the language's environment lookup) \
and never print, echo, log or write out their values.",
        names.join(", ")
    ))
}

/// Where the 1Password CLI is: on the `PATH`, else where its installers
/// put it, else the copy Aries installed itself (`install_op`).
fn op_program(home: Option<&Path>) -> PathBuf {
    std::env::var_os("PATH")
        .into_iter()
        .flat_map(|path| std::env::split_paths(&path).collect::<Vec<_>>())
        .chain(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from))
        .chain(home.map(|home| home.join("bin")))
        .map(|dir| dir.join("op"))
        .find(|candidate| candidate.is_file())
        .unwrap_or_else(|| PathBuf::from("op"))
}

/// What op's absence is said as; the picker offers to install it on seeing it.
const OP_MISSING: &str = "The 1Password CLI (op) is not installed";

/// Where 1Password says which version of op is the latest.
const OP_FEED: &str = "https://app-updates.agilebits.com/check/1/0/CLI2/en/2.0.0/N";

/// What op installed by Aries must be signed as: by Apple's chain, as
/// 1Password (AgileBits, team 2BUA8C4S2C).
const OP_SIGNER: &str = r#"anchor apple generic and certificate leaf[subject.OU] = "2BUA8C4S2C""#;

/// A program run to its end: what it printed, or what it complained of.
async fn run_tool<I, S>(program: &str, args: I) -> Result<String, String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    let output = tokio::process::Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|error| format!("Could not run {program}: {error}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_owned())
    }
}

/// How curl is run here: following redirects, failing on an HTTP error.
const CURL: [&str; 6] = [
    "--location",
    "--fail",
    "--silent",
    "--show-error",
    "--retry",
    "3",
];

/// The 1Password CLI installed into the service's `bin`, from 1Password's
/// own downloads: its latest version for this Mac, kept only when signed
/// by 1Password. op is a single program; nothing else on the Mac changes.
async fn install_op(home: &Path) -> Result<Value, String> {
    if !cfg!(target_os = "macos") {
        return Err(
            "Aries installs the 1Password CLI on a Mac only: install op from 1Password's site"
                .into(),
        );
    }
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "amd64",
        other => return Err(format!("There is no 1Password CLI for {other}")),
    };
    let feed = run_tool("curl", CURL.iter().chain([&OP_FEED]))
        .await
        .map_err(|error| format!("Could not ask 1Password for the latest op: {error}"))?;
    let version = serde_json::from_str::<Value>(&feed)
        .ok()
        .and_then(|feed| feed["version"].as_str().map(str::to_owned))
        .filter(|v| !v.is_empty() && v.chars().all(|c| c.is_ascii_digit() || c == '.'))
        .ok_or("1Password did not say which op is the latest")?;
    let url = format!(
        "https://cache.agilebits.com/dist/1P/op2/pkg/v{version}/op_darwin_{arch}_v{version}.zip"
    );

    let bin = home.join("bin");
    fs::create_dir_all(&bin).map_err(|error| error.to_string())?;
    // Unpacked beside where it goes, then moved there whole.
    let work = tempfile::Builder::new()
        .prefix(".op-install")
        .tempdir_in(&bin)
        .map_err(|error| error.to_string())?;
    let zip = work.path().join("op.zip");
    let zip_arg = zip.to_string_lossy();
    run_tool(
        "curl",
        CURL.iter().copied().chain(["--output", &zip_arg, &url]),
    )
    .await
    .map_err(|error| format!("Could not download op {version}: {error}"))?;
    let into = work.path().to_string_lossy();
    run_tool("unzip", ["-oq", &zip_arg, "op", "-d", &into])
        .await
        .map_err(|error| format!("Could not unpack op {version}: {error}"))?;
    let unpacked = work.path().join("op");
    run_tool(
        "codesign",
        [
            "--verify",
            "--strict",
            &format!("-R={OP_SIGNER}"),
            &unpacked.to_string_lossy(),
        ],
    )
    .await
    .map_err(|_| {
        format!("The op {version} downloaded is not signed by 1Password, so it was not installed")
    })?;
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&unpacked, fs::Permissions::from_mode(0o755))
            .map_err(|error| error.to_string())?;
    }
    let program = bin.join("op");
    fs::rename(&unpacked, &program).map_err(|error| error.to_string())?;
    Ok(json!({"path": program, "version": version}))
}

/// How often op is run again when it could not reach the 1Password app,
/// which happens now and then when it is asked twice in a row.
const CONNECT_TRIES: u32 = 3;

async fn run_op(program: &Path, args: &[String]) -> Result<String, String> {
    let mut tries = 0;
    loop {
        tries += 1;
        match run_op_once(program, args).await {
            Err(error) if tries < CONNECT_TRIES && unreachable_app(&error) => {
                tokio::time::sleep(Duration::from_millis(800 * u64::from(tries))).await;
            }
            result => return result,
        }
    }
}

/// Whether op's complaint is that it could not reach the 1Password app
/// (not that anything was refused or missing).
fn unreachable_app(error: &str) -> bool {
    error.contains("couldn't connect to the 1Password desktop app")
        || error.starts_with("connecting to desktop app")
        // The app could not reach 1Password's servers for a session (its
        // log says an HTTP error); the next try usually can.
        || error.contains("cannot setup session")
}

async fn run_op_once(program: &Path, args: &[String]) -> Result<String, String> {
    // `--cache=false`: the `op` daemon waits on prompts nobody sees when
    // asked by a program with no terminal.
    let mut command = tokio::process::Command::new(program);
    command
        .arg("--cache=false")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let output = match tokio::time::timeout(READ_TIMEOUT, command.output()).await {
        Err(_) => return Err("1Password did not answer in time (was it unlocked?)".into()),
        Ok(Err(error)) if error.kind() == io::ErrorKind::NotFound => {
            return Err(OP_MISSING.into());
        }
        Ok(Err(error)) => return Err(error.to_string()),
        Ok(Ok(output)) => output,
    };
    if !output.status.success() {
        // What op says of a failure names the reference, never a value.
        let said = op_error(&String::from_utf8_lossy(&output.stderr));
        return Err(if said.is_empty() {
            format!("1Password could not be read ({})", output.status)
        } else {
            said
        });
    }
    String::from_utf8(output.stdout)
        .map_err(|_| "1Password answered with something not text".into())
}

/// op's last line of complaint, without its `[ERROR]` and timestamp.
fn op_error(stderr: &str) -> String {
    let line = stderr
        .lines()
        .map(str::trim)
        .rfind(|line| !line.is_empty())
        .unwrap_or_default();
    let mut words = line
        .trim_start_matches("[ERROR]")
        .split_whitespace()
        .peekable();
    let stamp = |word: &str, sep: char| {
        word.split(sep).count() == 3 && word.chars().all(|c| c.is_ascii_digit() || c == sep)
    };
    if words.peek().is_some_and(|word| stamp(word, '/')) {
        words.next();
    }
    if words.peek().is_some_and(|word| stamp(word, ':')) {
        words.next();
    }
    words
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(300)
        .collect()
}

fn account_args(account: Option<&str>) -> Vec<String> {
    account
        .map(|account| vec![format!("--account={account}")])
        .unwrap_or_default()
}

/// Reads `references` together (one unlock for all), else one at a time.
async fn read_all(
    program: &Path,
    account: Option<&str>,
    references: &[&str],
) -> Vec<Result<String, String>> {
    if references.len() > 1 {
        let separator = format!("__aries-secret-{}__", uuid::Uuid::new_v4());
        let template: String = references
            .iter()
            .map(|reference| format!("{{{{ {reference} }}}}{separator}"))
            .collect();
        // op does not read a template from a pipe it did not open itself.
        if let Ok(file) = tempfile::NamedTempFile::new()
            && fs::write(file.path(), template).is_ok()
        {
            let mut args = vec!["inject".to_owned()];
            args.extend(account_args(account));
            args.extend(["-i".to_owned(), file.path().display().to_string()]);
            if let Ok(out) = run_op(program, &args).await {
                let mut values: Vec<&str> = out.split(&separator).collect();
                let trailing = values.pop();
                if values.len() == references.len()
                    && trailing.is_some_and(|rest| rest.trim().is_empty())
                {
                    return values
                        .into_iter()
                        .map(|value| Ok(value.to_owned()))
                        .collect();
                }
            }
        }
    }
    let mut values = Vec::new();
    for reference in references {
        let mut args = vec!["read".to_owned(), "--no-newline".to_owned()];
        args.extend(account_args(account));
        args.push((*reference).to_owned());
        values.push(run_op(program, &args).await);
    }
    values
}

/// The values of `references` (name, reference): from memory when read
/// before, else from 1Password. One that cannot be read is left out,
/// and the reason given by name.
pub async fn resolve(home: Option<&Path>, references: &References) -> (Vars, Vars) {
    resolve_each(&op_program(home), references, false).await
}

/// `references` read account by account.
async fn resolve_each(program: &Path, references: &References, fresh: bool) -> (Vars, Vars) {
    let mut accounts: Vec<&Option<String>> = Vec::new();
    for (_, _, account) in references {
        if !accounts.contains(&account) {
            accounts.push(account);
        }
    }
    let (mut values, mut failed) = (Vec::new(), Vec::new());
    for account in accounts {
        let these: Vars = references
            .iter()
            .filter(|(_, _, of)| of == account)
            .map(|(name, reference, _)| (name.clone(), reference.clone()))
            .collect();
        let (read, not) = resolve_with(program, &these, account.as_deref(), fresh).await;
        values.extend(read);
        failed.extend(not);
    }
    (values, failed)
}

async fn resolve_with(
    program: &Path,
    references: &[(String, String)],
    account: Option<&str>,
    fresh: bool,
) -> (Vec<(String, String)>, Vec<(String, String)>) {
    let cached = |reference: &str| {
        CACHE.with(|cache| cache.borrow().get(&cache_key(account, reference)).cloned())
    };
    let (mut values, mut failed) = (Vec::new(), Vec::new());
    if references.is_empty() {
        return (values, failed);
    }
    let lock = READING.with(Rc::clone);
    let _reading = lock.lock().await;
    let mut wanted: Vec<&str> = Vec::new();
    for (_, reference) in references {
        if (fresh || cached(reference).is_none()) && !wanted.contains(&reference.as_str()) {
            wanted.push(reference);
        }
    }
    let mut errors: HashMap<&str, String> = HashMap::new();
    if !wanted.is_empty() {
        for (reference, read) in wanted.iter().zip(read_all(program, account, &wanted).await) {
            match read {
                Ok(value) if !value.is_empty() => CACHE.with(|cache| {
                    cache
                        .borrow_mut()
                        .insert(cache_key(account, reference), value);
                }),
                Ok(_) => {
                    errors.insert(reference, "This field is empty in 1Password".into());
                }
                Err(error) => {
                    errors.insert(reference, error);
                }
            }
        }
    }
    for (name, reference) in references {
        match cached(reference) {
            Some(value) if !errors.contains_key(reference.as_str()) => {
                values.push((name.clone(), value))
            }
            _ => failed.push((
                name.clone(),
                errors
                    .get(reference.as_str())
                    .cloned()
                    .unwrap_or_else(|| "1Password could not be read".into()),
            )),
        }
    }
    (values, failed)
}

/// An id op is handed as an argument: never one it would take for a flag.
fn op_id(value: &Value, what: &str) -> Result<String, String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty() && !id.starts_with('-') && id.len() <= 256)
        .map(str::to_owned)
        .ok_or_else(|| format!("No {what} given"))
}

fn parse_op(out: &str) -> Result<Value, String> {
    serde_json::from_str(out).map_err(|_| "1Password answered with something unexpected".to_owned())
}

/// The accounts op is signed in to: who, where, and the one chosen here.
/// With `details`, when there is more than one, each one's name and kind
/// too ("Our family", FAMILY), which tell apart two of one email at one
/// address. Asking about an account needs it unlocked (a fingerprint for
/// each), so it is asked once ever: what op says is kept in the store.
async fn op_accounts(program: &Path, home: &Path, details: bool) -> Result<Value, String> {
    let out = run_op(
        program,
        &["account".into(), "list".into(), "--format=json".into()],
    )
    .await?;
    let listed: Vec<Value> = parse_op(&out)?.as_array().cloned().unwrap_or_default();
    let mut store = read_store(home).map_err(|error| error.to_string())?;
    let mut learned = false;
    let mut accounts = Vec::new();
    // Chosen before by its user id: the account's own id from now on (two
    // accounts of one email at one address are told apart only by it).
    if let Some(chosen) = account_of(&store)
        && let Some(account) = listed.iter().find(|a| a["user_uuid"] == chosen.as_str())
        && let Some(id) = account["account_uuid"].as_str()
    {
        store["onePasswordAccount"] = json!(id);
        learned = true;
    }
    for account in &listed {
        // The account's id, which `--account` always takes as that one.
        let id = account["account_uuid"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let mut about = store["onePasswordAccounts"][&id].clone();
        // Learned before by its user id: kept under the account's from now on.
        if let Some(user) = account["user_uuid"]
            .as_str()
            .filter(|user| !user.is_empty())
            && let Some(known) = store["onePasswordAccounts"]
                .as_object_mut()
                .and_then(|known| known.remove(user))
        {
            if about.is_null() && !id.is_empty() {
                about = known;
                store["onePasswordAccounts"][&id] = about.clone();
            }
            learned = true;
        }
        if about.is_null() && details && listed.len() > 1 && !id.is_empty() && !id.starts_with('-')
        {
            let args = [
                "account".to_owned(),
                "get".to_owned(),
                format!("--account={id}"),
                "--format=json".to_owned(),
            ];
            match run_op(program, &args).await.and_then(|out| parse_op(&out)) {
                Ok(got) => {
                    about = json!({"name":got["name"],"type":got["type"]});
                    if !store["onePasswordAccounts"].is_object() {
                        store["onePasswordAccounts"] = json!({});
                    }
                    store["onePasswordAccounts"][&id] = about.clone();
                    learned = true;
                }
                Err(error) => eprintln!("Asking 1Password about an account: {error}"),
            }
        }
        let short: String = id.chars().take(6).collect();
        accounts.push(
            json!({"id":id,"email":account["email"],"url":account["url"],
            "name":about["name"],"type":about["type"],"short":short}),
        );
    }
    if learned {
        // Read again: a variable may have been set while op was asked.
        let mut now = read_store(home).map_err(|error| error.to_string())?;
        now["onePasswordAccounts"] = store["onePasswordAccounts"].clone();
        if now["onePasswordAccount"] != store["onePasswordAccount"] {
            now["onePasswordAccount"] = store["onePasswordAccount"].clone();
            CACHE.with(|cache| cache.borrow_mut().clear());
        }
        write_store(home, &now).map_err(|error| error.to_string())?;
    }
    Ok(json!({"accounts":accounts,"selected":account_of(&store)}))
}

/// The account a picking request names, else the default.
fn picking_from(store: &Value, request: &Value) -> Result<Option<String>, String> {
    Ok(account_given(&request["account"])?.or_else(|| account_of(store)))
}

/// The items of the account chosen, to pick from: titles, never contents.
async fn op_items(program: &Path, store: &Value, request: &Value) -> Result<Value, String> {
    let mut args = vec![
        "item".to_owned(),
        "list".to_owned(),
        "--format=json".to_owned(),
    ];
    args.extend(account_args(picking_from(store, request)?.as_deref()));
    let out = run_op(program, &args).await?;
    let mut items: Vec<Value> = parse_op(&out)?
        .as_array()
        .into_iter()
        .flatten()
        .map(|item| {
            json!({"id":item["id"],"title":item["title"],"category":item["category"],
                "vault":{"id":item["vault"]["id"],"name":item["vault"]["name"]}})
        })
        .collect();
    items.sort_by_key(|item| item["title"].as_str().unwrap_or_default().to_lowercase());
    Ok(json!({"items":items}))
}

/// An item's fields, each with its secret reference: labels, never values
/// (what op says of them stays here).
async fn op_fields(program: &Path, store: &Value, request: &Value) -> Result<Value, String> {
    let item = op_id(&request["itemId"], "item")?;
    let mut args = vec![
        "item".to_owned(),
        "get".to_owned(),
        item,
        "--format=json".to_owned(),
    ];
    if !request["vaultId"].is_null() {
        args.extend(["--vault".to_owned(), op_id(&request["vaultId"], "vault")?]);
    }
    args.extend(account_args(picking_from(store, request)?.as_deref()));
    let got = parse_op(&run_op(program, &args).await?)?;
    Ok(json!({
        "item":{"id":got["id"],"title":got["title"],"vault":{"id":got["vault"]["id"],"name":got["vault"]["name"]}},
        "fields":fields_of(&got),
    }))
}

/// The fields of what `op item get` said that can be read by reference,
/// without their values; one that is empty is left out.
fn fields_of(item: &Value) -> Vec<Value> {
    item["fields"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|field| field["value"].as_str() != Some(""))
        .filter_map(|field| {
            let reference = field["reference"].as_str().filter(|r| is_reference(r))?;
            let label = field["label"].as_str().filter(|label| !label.is_empty())?;
            Some(json!({"id":field["id"],"label":label,"type":field["type"],
                "section":field["section"]["label"],"reference":reference}))
        })
        .collect()
}

/// Sets several at once (from a 1Password item): all are checked first,
/// so none is set when one cannot be.
fn import(home: &Path, request: &Value) -> Result<(), String> {
    let vars = request["vars"].as_array().ok_or("No variables given")?;
    let mut names = Vec::new();
    for var in vars {
        let name = var["name"].as_str().map(str::trim).unwrap_or_default();
        if let Some(why) = refused(name) {
            return Err(format!("{name}: {why}"));
        }
        if names.contains(&name) {
            return Err(format!("{name} is given twice"));
        }
        if !var["value"]
            .as_str()
            .is_some_and(|value| !value.is_empty() && !value.contains('\0'))
        {
            return Err(format!("{name} needs a value"));
        }
        names.push(name);
    }
    for var in vars {
        set(
            home,
            &json!({"name":var["name"],"value":var["value"],"secret":var["secret"] != false,
                "account":var["account"]}),
        )?;
    }
    Ok(())
}

/// What the agents' own settings give (`agent_env`), by agent: names,
/// whether each looks secret, is set here already or may not be; never
/// a value.
fn agents_found(home: &Path) -> Result<Value, String> {
    let config = crate::config::read(home).map_err(|error| error.to_string())?;
    let store = read_store(home).map_err(|error| error.to_string())?;
    let set_here = |name: &str| {
        store["vars"]
            .as_array()
            .is_some_and(|vars| vars.iter().any(|var| var["name"] == name))
    };
    let sources: Vec<Value> = crate::agent_env::found(&config)
        .iter()
        .map(|found| {
            let vars: Vec<Value> = found
                .vars
                .iter()
                .map(|(name, value)| {
                    json!({
                        "name": name,
                        "secret": crate::agent_env::looks_secret(name, value),
                        "set": set_here(name),
                        "refused": refused(name),
                    })
                })
                .collect();
            json!({"id":found.id,"label":found.label,
                "path":crate::agent_env::shown_path(&found.path),"vars":vars})
        })
        .collect();
    Ok(json!({ "sources": sources }))
}

/// Sets those named, as secrets or not, with the values the agent `from`
/// was given: all are checked first, so none is set when one cannot be.
fn import_from_agent(home: &Path, request: &Value) -> Result<(), String> {
    let config = crate::config::read(home).map_err(|error| error.to_string())?;
    let from = request["from"].as_str().unwrap_or_default();
    let found = crate::agent_env::found(&config)
        .into_iter()
        .find(|found| found.id == from)
        .ok_or_else(|| format!("No variables found for {from}"))?;
    let chosen = request["vars"].as_array().ok_or("No variables given")?;
    let mut vars = Vec::new();
    for var in chosen {
        let name = var["name"].as_str().unwrap_or_default();
        let value = found
            .vars
            .iter()
            .find(|(found, _)| found == name)
            .map(|(_, value)| value)
            .ok_or_else(|| format!("{name} is not in {}", found.label))?;
        vars.push(json!({"name":name,"value":value,"secret":var["secret"] == true}));
    }
    import(home, &json!({ "vars": vars }))
}

/// `env/…` requests: `list`, `set`, `import`, `remove`, `settings` (the
/// 1Password account), `check` (whether one can be read now, never its
/// value), `op/accounts`, `op/items`, `op/fields` to pick from 1Password
/// (names and references, never values), and `agents`, `agents/import`
/// to bring over what an agent was given in its own settings (names
/// only, the values read here).
pub async fn handle(home: PathBuf, request: &Value) -> Result<Value, String> {
    handle_with(&op_program(Some(&home)), home, request).await
}

async fn handle_with(program: &Path, home: PathBuf, request: &Value) -> Result<Value, String> {
    let kind = request["type"].as_str().unwrap_or_default();
    let mut payload = match kind {
        "env/list" => shown(&read_store(&home).map_err(|error| error.to_string())?),
        "env/set" => {
            set(&home, request)?;
            shown(&read_store(&home).map_err(|error| error.to_string())?)
        }
        "env/agents" => agents_found(&home)?,
        "env/agents/import" => {
            import_from_agent(&home, request)?;
            shown(&read_store(&home).map_err(|error| error.to_string())?)
        }
        "env/import" => {
            import(&home, request)?;
            shown(&read_store(&home).map_err(|error| error.to_string())?)
        }
        "env/op/install" => install_op(&home).await?,
        "env/op/accounts" => op_accounts(program, &home, request["details"] == true).await?,
        "env/op/items" => {
            op_items(
                program,
                &read_store(&home).map_err(|e| e.to_string())?,
                request,
            )
            .await?
        }
        "env/op/fields" => {
            op_fields(
                program,
                &read_store(&home).map_err(|e| e.to_string())?,
                request,
            )
            .await?
        }
        "env/remove" => {
            remove(&home, request["name"].as_str().unwrap_or_default())?;
            shown(&read_store(&home).map_err(|error| error.to_string())?)
        }
        "env/settings" => {
            let mut store = read_store(&home).map_err(|error| error.to_string())?;
            store["onePasswordAccount"] = json!(account_given(&request["onePasswordAccount"])?);
            write_store(&home, &store).map_err(|error| error.to_string())?;
            CACHE.with(|cache| cache.borrow_mut().clear());
            shown(&store)
        }
        "env/check" => {
            let name = request["name"].as_str().unwrap_or_default();
            let store = read_store(&home).map_err(|error| error.to_string())?;
            let var = store["vars"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|var| var["name"] == name)
                .ok_or_else(|| format!("{name} is not set"))?;
            let value = var["value"].as_str().unwrap_or_default().to_owned();
            if is_reference(&value) {
                let one = vec![(name.to_owned(), value, account_for(&store, var))];
                let (_, failed) = resolve_each(program, &one, true).await;
                match failed.into_iter().next() {
                    Some((_, error)) => json!({"name":name,"ok":false,"error":error}),
                    None => json!({"name":name,"ok":true}),
                }
            } else {
                json!({"name":name,"ok":!value.is_empty()})
            }
        }
        _ => return Err(format!("Unknown request {kind}")),
    };
    payload["requestId"] = request["requestId"].clone();
    Ok(envelope(&format!("{kind}/response"), payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run<F: std::future::Future>(future: F) -> F::Output {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        tokio::task::LocalSet::new().block_on(&runtime, future)
    }

    fn request(kind: &str, fields: Value) -> Value {
        let mut request = fields;
        request["type"] = json!(kind);
        request
    }

    #[test]
    fn names_the_system_aries_or_a_sign_in_owns_are_refused() {
        for name in ["SIGNOZ_API_KEY", "posthog_key", "_X", "OPENAI_API_KEY"] {
            assert_eq!(refused(name), None, "{name}");
        }
        for name in [
            "",
            "1X",
            "A-B",
            "A B",
            "PATH",
            "HOME",
            "ARIES_AGENT_TOKEN",
            "DYLD_INSERT_LIBRARIES",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_BASE_URL",
            "CODEX_HOME",
            "CLAUDE_CODE_USE_BEDROCK",
        ] {
            assert!(refused(name).is_some(), "{name}");
        }
    }

    #[test]
    fn a_secret_is_said_to_be_set_and_never_shown() {
        let home = tempfile::tempdir().unwrap();
        run(async {
            for (name, value, secret) in [
                ("PLAIN", "hello", false),
                ("TOKEN", "s3cr3t", true),
                ("SIGNOZ_API_KEY", "op://Teable/SigNoz/credential", true),
            ] {
                handle(
                    home.path().to_owned(),
                    &request(
                        "env/set",
                        json!({"name":name,"value":value,"secret":secret}),
                    ),
                )
                .await
                .unwrap();
            }
            let listed = handle(home.path().to_owned(), &request("env/list", json!({})))
                .await
                .unwrap();
            let text = listed.to_string();
            assert!(!text.contains("s3cr3t"));
            let vars = &listed["message"]["payload"]["vars"];
            assert_eq!(vars[0]["value"], "hello");
            assert_eq!(vars[1]["value"], Value::Null);
            assert_eq!(vars[1]["set"], true);
            assert_eq!(vars[2]["source"], "1password");
            assert_eq!(vars[2]["value"], "op://Teable/SigNoz/credential");
            // Its name and kind change; the value stays as it was.
            handle(
                home.path().to_owned(),
                &request(
                    "env/set",
                    json!({"name":"API_TOKEN","previous":"TOKEN","secret":true}),
                ),
            )
            .await
            .unwrap();
            let (plain, references) = for_agents(home.path());
            assert_eq!(
                plain,
                vec![
                    ("PLAIN".into(), "hello".into()),
                    ("API_TOKEN".into(), "s3cr3t".into())
                ]
            );
            assert_eq!(
                references,
                vec![(
                    "SIGNOZ_API_KEY".into(),
                    "op://Teable/SigNoz/credential".into(),
                    None
                )]
            );
            handle(
                home.path().to_owned(),
                &request("env/remove", json!({"name":"PLAIN"})),
            )
            .await
            .unwrap();
            assert_eq!(for_agents(home.path()).0.len(), 1);
            assert!(
                handle(
                    home.path().to_owned(),
                    &request("env/set", json!({"name":"PATH","value":"/x"}))
                )
                .await
                .is_err()
            );
        });
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(home.path().join(FILE))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o077, 0, "only its owner reads it");
        }
    }

    #[cfg(unix)]
    #[test]
    fn references_are_read_together_once_and_kept() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let count = dir.path().join("count");
        let program = dir.path().join("op");
        // A stand-in for op: `inject` swaps each reference for its last
        // path segment upper-cased; `read` does the same for one.
        let script = r#"#!/bin/sh
echo x >> 'COUNT'
for a; do last=$a; done
case "$*" in *missing*) echo '[ERROR] item not found' >&2; exit 1;; esac
case "$2" in
inject) perl -pe 's#\{\{ op://\S*/(\S+) \}\}#uc($1)#ge' "$last";;
read) printf '%s' "${last##*/}" | tr a-z A-Z;;
esac
"#;
        fs::write(
            &program,
            script.replace("COUNT", &count.display().to_string()),
        )
        .unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        let refs = vec![
            ("A".to_owned(), "op://v/item/alpha".to_owned()),
            ("B".to_owned(), "op://v/item/beta".to_owned()),
        ];
        run(async {
            let (values, failed) = resolve_with(&program, &refs, Some("acct"), false).await;
            assert!(failed.is_empty(), "{failed:?}");
            assert_eq!(
                values,
                vec![("A".into(), "ALPHA".into()), ("B".into(), "BETA".into())]
            );
            // Kept: asked again, op is not.
            let calls = fs::read_to_string(&count).unwrap().lines().count();
            let (again, _) = resolve_with(&program, &refs, Some("acct"), false).await;
            assert_eq!(again, values);
            assert_eq!(fs::read_to_string(&count).unwrap().lines().count(), calls);
            // One op cannot read is left out, with why.
            let bad = vec![("C".to_owned(), "op://v/item/missing".to_owned())];
            let (none, failed) = resolve_with(&program, &bad, Some("acct"), false).await;
            assert!(none.is_empty());
            assert_eq!(failed[0].0, "C");
            assert!(failed[0].1.contains("item not found"), "{}", failed[0].1);
        });
    }

    #[cfg(unix)]
    #[test]
    fn picking_from_1password_sees_names_and_references_never_values() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("op");
        let script = r#"#!/bin/sh
printf '%s\n' "$*" >> 'ARGS'
case "$2 $3" in
"account list") echo '[{"url":"my.1password.com","email":"me@example.com","user_uuid":"U1","account_uuid":"A1"},{"url":"team.1password.com","email":"me@team.example","user_uuid":"U2","account_uuid":"A2"}]' ;;
"account get") case "$*" in *A1*) echo '{"id":"A1","name":"Our family","type":"FAMILY","domain":"my"}' ;; *) exit 1 ;; esac ;;
"item list") echo '[{"id":"i2","title":"zeta","category":"LOGIN","vault":{"id":"v1","name":"Private"}},{"id":"i1","title":"Teable Ops","category":"API_CREDENTIAL","vault":{"id":"v1","name":"Private"},"additional_information":"x"}]' ;;
"item get") echo '{"id":"i1","title":"Teable Ops","vault":{"id":"v1","name":"Private"},"fields":[
 {"id":"f1","type":"CONCEALED","label":"SIGNOZ_API_KEY","value":"VERY-SECRET-1","reference":"op://Private/Teable Ops/SIGNOZ_API_KEY"},
 {"id":"f2","type":"STRING","label":"empty","value":"","reference":"op://Private/Teable Ops/empty"},
 {"id":"f3","type":"CONCEALED","label":"token","section":{"id":"s","label":"Prod"},"value":"VERY-SECRET-2","reference":"op://Private/Teable Ops/Prod/token"},
 {"id":"notesPlain","type":"STRING","purpose":"NOTES","label":"notesPlain"}]}' ;;
esac
"#;
        let args = dir.path().join("args");
        fs::write(
            &program,
            script.replace("ARGS", &args.display().to_string()),
        )
        .unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        let home = tempfile::tempdir().unwrap();
        let ask = |kind: &str, fields: Value| {
            let (program, home) = (program.clone(), home.path().to_owned());
            let request = request(kind, fields);
            async move {
                handle_with(&program, home, &request).await.unwrap()["message"]["payload"].clone()
            }
        };
        run(async {
            let accounts = ask("env/op/accounts", json!({})).await;
            assert_eq!(
                accounts["accounts"][1]["id"], "A2",
                "an account is its own id"
            );
            assert_eq!(accounts["accounts"][0]["name"], Value::Null, "not asked");
            assert_eq!(accounts["selected"], Value::Null);
            let detailed = ask("env/op/accounts", json!({"details":true})).await;
            assert_eq!(detailed["accounts"][0]["name"], "Our family");
            assert_eq!(detailed["accounts"][0]["type"], "FAMILY");
            assert_eq!(
                detailed["accounts"][1]["name"],
                Value::Null,
                "op could not say"
            );
            assert_eq!(detailed["accounts"][1]["short"], "A2");
            // Told once, kept for good: op is not asked about it again.
            let asked_before = fs::read_to_string(&args)
                .unwrap()
                .matches("account get")
                .count();
            let later = ask("env/op/accounts", json!({"details":true})).await;
            assert_eq!(later["accounts"][0]["name"], "Our family");
            let asked_after = fs::read_to_string(&args)
                .unwrap()
                .matches("account get")
                .count();
            assert_eq!(
                asked_after,
                asked_before + 1,
                "only the one op could not say is asked again"
            );
            let kept: Value =
                serde_json::from_slice(&fs::read(home.path().join(FILE)).unwrap()).unwrap();
            assert_eq!(kept["onePasswordAccounts"]["A1"]["name"], "Our family");
            // Chosen by its user id before: taken as its account's id now.
            ask("env/settings", json!({"onePasswordAccount":"U2"})).await;
            let migrated = ask("env/op/accounts", json!({})).await;
            assert_eq!(migrated["selected"], "A2");
            // A name learned by its user id before is kept, op not asked.
            let mut store: Value =
                serde_json::from_slice(&fs::read(home.path().join(FILE)).unwrap()).unwrap();
            store["onePasswordAccounts"]["U2"] = json!({"name":"Team","type":"TEAM"});
            fs::write(home.path().join(FILE), store.to_string()).unwrap();
            let asked_before = fs::read_to_string(&args).unwrap();
            let carried = ask("env/op/accounts", json!({"details":true})).await;
            assert_eq!(carried["accounts"][1]["name"], "Team");
            assert_eq!(
                fs::read_to_string(&args)
                    .unwrap()
                    .matches("account get")
                    .count(),
                asked_before.matches("account get").count()
            );
            let kept: Value =
                serde_json::from_slice(&fs::read(home.path().join(FILE)).unwrap()).unwrap();
            assert_eq!(kept["onePasswordAccounts"]["A2"]["name"], "Team");
            assert_eq!(kept["onePasswordAccounts"].get("U2"), None);
            let items = ask("env/op/items", json!({})).await;
            assert_eq!(items["items"][0]["title"], "Teable Ops", "sorted by title");
            assert_eq!(items["items"][0].get("additional_information"), None);
            let fields = ask("env/op/fields", json!({"itemId":"i1","vaultId":"v1"})).await;
            let text = fields.to_string();
            assert!(!text.contains("VERY-SECRET"), "{text}");
            let labels: Vec<_> = fields["fields"]
                .as_array()
                .unwrap()
                .iter()
                .map(|f| f["label"].clone())
                .collect();
            assert_eq!(labels, vec![json!("SIGNOZ_API_KEY"), json!("token")]);
            assert_eq!(fields["fields"][1]["section"], "Prod");
            // The account chosen is the one asked; an id is never a flag.
            let asked = fs::read_to_string(&args).unwrap();
            assert!(
                asked.contains("item get i1 --format=json --vault v1 --account=A2"),
                "{asked}"
            );
            let flag = handle_with(
                &program,
                home.path().to_owned(),
                &request("env/op/fields", json!({"itemId":"--help"})),
            )
            .await;
            assert!(flag.is_err());
            // Several set at once, or none when one cannot be.
            let bad = handle_with(
                &program,
                home.path().to_owned(),
                &request(
                    "env/import",
                    json!({"vars":[
                {"name":"SIGNOZ_API_KEY","value":"op://Private/Teable Ops/SIGNOZ_API_KEY"},
                {"name":"PATH","value":"op://Private/Teable Ops/Prod/token"}]}),
                ),
            )
            .await;
            assert!(bad.is_err());
            assert!(for_agents(home.path()).1.is_empty());
            ask(
                "env/import",
                json!({"vars":[
                {"name":"SIGNOZ_API_KEY","value":"op://Private/Teable Ops/SIGNOZ_API_KEY","account":"A1"},
                {"name":"TEABLE_OPS_TOKEN","value":"op://Private/Teable Ops/Prod/token"}]}),
            )
            .await;
            // Each is read from the account it was picked from; one with
            // none, from the default.
            let account_of = |name: &str| {
                for_agents(home.path())
                    .1
                    .into_iter()
                    .find(|(n, _, _)| n == name)
                    .unwrap()
                    .2
            };
            assert_eq!(account_of("SIGNOZ_API_KEY").as_deref(), Some("A1"));
            assert_eq!(account_of("TEABLE_OPS_TOKEN").as_deref(), Some("A2"));
            ask("env/settings", json!({"onePasswordAccount":""})).await;
            assert_eq!(
                account_of("SIGNOZ_API_KEY").as_deref(),
                Some("A1"),
                "the default changing does not move it"
            );
            assert_eq!(account_of("TEABLE_OPS_TOKEN"), None);
            // Renamed, it stays in its account; given a new reference, it
            // is in the one it is given with.
            ask(
                "env/set",
                json!({"name":"SIGNOZ_KEY","previous":"SIGNOZ_API_KEY","secret":true}),
            )
            .await;
            assert_eq!(account_of("SIGNOZ_KEY").as_deref(), Some("A1"));
            assert_eq!(ask("env/list", json!({})).await["vars"][0]["account"], "A1");
            ask(
                "env/set",
                json!({"name":"SIGNOZ_KEY","value":"op://Private/Other/key","secret":true}),
            )
            .await;
            assert_eq!(account_of("SIGNOZ_KEY"), None);
            // The picker may look in an account other than the default.
            ask("env/op/items", json!({"account":"A1"})).await;
            assert!(
                fs::read_to_string(&args)
                    .unwrap()
                    .contains("item list --format=json --account=A1")
            );
            let flag = handle_with(
                &program,
                home.path().to_owned(),
                &request("env/op/items", json!({"account":"--help"})),
            )
            .await;
            assert!(flag.is_err());
        });
    }

    #[cfg(unix)]
    #[test]
    fn op_is_asked_again_when_it_could_not_reach_the_app() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("op");
        let script = r#"#!/bin/sh
echo x >> 'TRIES'
if [ "$(wc -l < 'TRIES')" -lt 2 ]; then
  echo "[ERROR] 2026/12/08 12:00:00 connecting to desktop app: 1Password CLI couldn't connect to the 1Password desktop app." >&2; exit 1
fi
case "$*" in *missing*) echo '[ERROR] 2026/12/08 12:00:00 item not found' >&2; exit 1 ;; esac
printf ok
"#;
        let tries = dir.path().join("tries");
        fs::write(
            &program,
            script.replace("TRIES", &tries.display().to_string()),
        )
        .unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        run(async {
            assert_eq!(
                run_op(&program, &["read".into(), "op://v/i/f".into()]).await,
                Ok("ok".into())
            );
            assert_eq!(fs::read_to_string(&tries).unwrap().lines().count(), 2);
            // Anything else is said at once.
            let missing = run_op(&program, &["read".into(), "op://v/missing/f".into()]).await;
            assert_eq!(missing, Err("item not found".into()));
            assert_eq!(fs::read_to_string(&tries).unwrap().lines().count(), 3);
        });
    }

    #[test]
    fn op_s_complaint_is_its_words() {
        assert_eq!(
            op_error("[ERROR] 2026/12/08 12:01:02 \"op://v/i/f\" isn't an item in the vault\n"),
            "\"op://v/i/f\" isn't an item in the vault"
        );
        assert_eq!(
            op_error("warming up\n[ERROR] 2026/12/08 not signed in\n\n"),
            "not signed in"
        );
        assert_eq!(op_error(""), "");
    }

    #[test]
    fn the_agent_is_told_names_never_values() {
        assert_eq!(hint(&[]), None);
        let told = hint(&["SIGNOZ_API_KEY", "POSTHOG_KEY"]).unwrap();
        assert!(told.contains("SIGNOZ_API_KEY, POSTHOG_KEY"));
        assert!(told.contains("never print"));
    }

    #[test]
    fn an_agent_s_variables_come_over_by_name_their_values_never_shown() {
        let home = tempfile::tempdir().unwrap();
        let claude = home.path().join("claude");
        fs::create_dir_all(&claude).unwrap();
        fs::write(
            claude.join("settings.json"),
            r#"{"env":{"SIGNOZ_URL":"https://signoz.example","SIGNOZ_API_KEY":"s3cr3t","ANTHROPIC_MODEL":"x"}}"#,
        )
        .unwrap();
        fs::write(
            home.path().join("config.json"),
            json!({"providers":{"claude":{"env":{"CLAUDE_CONFIG_DIR":claude}}}}).to_string(),
        )
        .unwrap();
        run(async {
            let listed = handle(home.path().to_owned(), &request("env/agents", json!({})))
                .await
                .unwrap();
            assert!(!listed.to_string().contains("s3cr3t"));
            let vars = listed["message"]["payload"]["sources"][0]["vars"].clone();
            let var = |name: &str| {
                vars.as_array()
                    .unwrap()
                    .iter()
                    .find(|var| var["name"] == name)
                    .cloned()
                    .unwrap()
            };
            assert_eq!(var("SIGNOZ_URL")["secret"], false);
            assert_eq!(var("SIGNOZ_API_KEY")["secret"], true);
            assert!(var("ANTHROPIC_MODEL")["refused"].is_string());
            let refused = handle(
                home.path().to_owned(),
                &request(
                    "env/agents/import",
                    json!({"from":"claude","vars":[{"name":"SIGNOZ_URL"},{"name":"ANTHROPIC_MODEL"}]}),
                ),
            )
            .await;
            assert!(refused.is_err());
            assert!(
                read_store(home.path()).unwrap()["vars"]
                    .as_array()
                    .unwrap()
                    .is_empty()
            );
            let imported = handle(
                home.path().to_owned(),
                &request(
                    "env/agents/import",
                    json!({"from":"claude","vars":[{"name":"SIGNOZ_URL","secret":false},
                        {"name":"SIGNOZ_API_KEY","secret":true}]}),
                ),
            )
            .await
            .unwrap();
            assert!(!imported.to_string().contains("s3cr3t"));
            let (plain, _) = for_agents(home.path());
            assert_eq!(
                plain,
                [
                    ("SIGNOZ_URL", "https://signoz.example"),
                    ("SIGNOZ_API_KEY", "s3cr3t")
                ]
                .map(|(n, v)| (n.to_owned(), v.to_owned()))
            );
            let again = handle(home.path().to_owned(), &request("env/agents", json!({})))
                .await
                .unwrap();
            let set: Vec<_> = again["message"]["payload"]["sources"][0]["vars"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|var| var["set"] == true)
                .map(|var| var["name"].clone())
                .collect();
            assert_eq!(set, [json!("SIGNOZ_URL"), json!("SIGNOZ_API_KEY")]);
        });
    }
}
