//! Environment variables every agent gets, whatever its provider.
//!
//! Kept in `env.json` of the service's home (owner-only, as every file
//! the service writes), apart from `config.json`, which clients read
//! whole. Each is a name and a value; the value may be a 1Password
//! secret reference (`op://vault/item/field`), read with the `op` CLI
//! when an agent starts and kept after, so a conversation started from
//! the phone later needs no unlock at the Mac. Kept for as long as the
//! user chose (`onePasswordKeep`: a day (the default), a week, a month,
//! or only until the service restarts): on a Mac in the login Keychain
//! between restarts ([`keychain`]), so one unlock lasts that long; after
//! that the next agent's start reads it again. One that
//! could not be read is not asked again for a while ([`RETRY_AFTER`]),
//! nor after the user refused the unlock: each new conversation would
//! otherwise bring 1Password's prompt up again. Settings shows why, and
//! checking a variable there reads it again at once. One marked
//! secret is never told to a client: it is said to be set, and a client
//! may set it again but not read it.
//!
//! 1Password is read through its app (an unlock when asked), or, once
//! the user pastes one, a service account's token ([`service_account`]):
//! kept in the Keychain and handed to op as `OP_SERVICE_ACCOUNT_TOKEN`,
//! it reads only the vaults it was given and never asks anyone, so a
//! conversation from the phone or an automation at night reads too.
//!
//! A value may also name a secret of a 1Password Environment
//! (`op-env://<environment id>/<NAME>`), which has no `op://` reference:
//! read with `op environment secret list --reveal`, the Environment's
//! secrets all at once.
//!
//! Each reaches the agent's process (and so the commands it runs) as an
//! environment variable, and the agent is told their names and to use
//! them by name, not print them.

use crate::host::envelope;
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    process::Stdio,
    rc::Rc,
    time::{Duration, Instant},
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

/// How long a reference that could not be read is left alone before an
/// agent's start asks 1Password again.
const RETRY_AFTER: Duration = Duration::from_secs(30 * 60);

const DAY: u64 = 24 * 60 * 60;
/// How long values read from 1Password may be kept, as a client chooses:
/// until the service restarts (in memory only), or that many days.
const KEEPS: [(&str, Option<u64>); 4] = [
    ("restart", None),
    ("1d", Some(DAY)),
    ("7d", Some(7 * DAY)),
    ("30d", Some(30 * DAY)),
];
const DEFAULT_KEEP: &str = "1d";

thread_local! {
    /// Values read from 1Password, by account and reference, with when
    /// (seconds since the epoch).
    static CACHE: RefCell<HashMap<String, (String, u64)>> = RefCell::new(HashMap::new());
    /// Whether what the Keychain keeps was brought into `CACHE`.
    static LOADED: Cell<bool> = const { Cell::new(false) };
    /// Monotonic generation bumped on every cache invalidation (`forget` / `forget_all`)
    /// so an in-flight `read_all` can never write stale values back after an account change.
    static CACHE_GEN: Cell<u64> = const { Cell::new(0) };
    /// Why a reference could not be read, and when, by account and
    /// reference: not asked again until [`RETRY_AFTER`] has passed.
    static FAILED: RefCell<HashMap<String, (String, Instant)>> = RefCell::new(HashMap::new());
    /// One read from 1Password at a time: two agents starting together
    /// ask for one unlock, not two.
    static READING: Rc<tokio::sync::Mutex<()>> = Rc::new(tokio::sync::Mutex::new(()));
    /// The service account's token, once read from the Keychain (`Some(None)`:
    /// none is set, 1Password is read through its app).
    static TOKEN: RefCell<Option<Option<String>>> = const { RefCell::new(None) };
}

/// The service account's token, when one is set: 1Password is read with
/// it, never through the app.
fn service_token() -> Option<String> {
    TOKEN.with(|token| {
        token
            .borrow_mut()
            .get_or_insert_with(|| {
                keychain::load(keychain::TOKEN)
                    .and_then(|bytes| String::from_utf8(bytes).ok())
                    .filter(|token| !token.is_empty())
            })
            .clone()
    })
}

/// What a service account's token looks like: `ops_` and no spaces.
fn is_token(token: &str) -> bool {
    token.starts_with("ops_")
        && token.len() <= 16 * 1024
        && !token.chars().any(|c| c.is_whitespace() || c.is_control())
}

pub(crate) fn read_store(home: &Path) -> io::Result<Value> {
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

/// Whether `value` is where a secret is in 1Password: an item's field
/// (`op://vault/item/field`) or an Environment's secret (`op-env://…`).
pub fn is_reference(value: &str) -> bool {
    is_item_reference(value) || environment_reference(value).is_some()
}

/// Whether `value` is a 1Password secret reference to an item's field.
fn is_item_reference(value: &str) -> bool {
    value.starts_with("op://") && value.len() <= 1024 && !value.contains(['\n', '\r', '{', '}'])
}

/// How a 1Password Environment's secret is written here.
const ENVIRONMENT_SCHEME: &str = "op-env://";

/// The Environment and the secret's name `value` names, when it is
/// `op-env://<environment id>/<NAME>`.
fn environment_reference(value: &str) -> Option<(&str, &str)> {
    let (environment, name) = value.strip_prefix(ENVIRONMENT_SCHEME)?.split_once('/')?;
    let id = !environment.is_empty()
        && environment.len() <= 128
        && environment.chars().all(|c| c.is_ascii_alphanumeric());
    let named = !name.is_empty() && name.len() <= 256 && !name.contains(['\n', '\r', '\0', '/']);
    (id && named).then_some((environment, name))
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
pub(crate) fn shown(store: &Value) -> Value {
    let vars: Vec<Value> = store["vars"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|var| {
            let value = var["value"].as_str().unwrap_or_default();
            let secret = var["secret"] == true;
            let reference = is_reference(value);
            let read_error = reference
                .then(|| failed_lately(reading_account(store, var).as_deref(), value))
                .flatten();
            json!({
                "name": var["name"],
                "secret": secret,
                "source": if reference { "1password" } else { "value" },
                "value": if secret && !reference { Value::Null } else { json!(value) },
                "set": !value.is_empty(),
                "account": var["account"],
                "environment": var["environment"],
                "readError": read_error,
            })
        })
        .collect();
    // Set: which vaults it reads, as 1Password said when it was pasted.
    let service_account = service_token().map(|_| {
        let said = &store["onePasswordServiceAccount"];
        json!({"vaults": said["vaults"].as_array().cloned().unwrap_or_default()})
    });
    json!({"vars":vars,"onePasswordAccount":store["onePasswordAccount"],
        "onePasswordKeep":keep_name(store),"onePasswordServiceAccount":service_account})
}

fn cache_key(account: Option<&str>, reference: &str) -> String {
    format!("{}\n{reference}", account.unwrap_or_default())
}

fn bump_cache_gen() {
    CACHE_GEN.with(|g| g.set(g.get().wrapping_add(1)));
}

fn forget(account: Option<&str>, value: &str) {
    if is_reference(value) {
        bump_cache_gen();
        let key = cache_key(account, value);
        CACHE.with(|cache| cache.borrow_mut().remove(&key));
        FAILED.with(|failed| failed.borrow_mut().remove(&key));
    }
}

/// Everything read from 1Password, and every failure, forgotten: the
/// account they are read from changed. Also clears the Keychain and marks
/// `LOADED = true` so a post-restart `load_kept` never resurrects stale secrets.
pub(crate) fn forget_all() {
    bump_cache_gen();
    LOADED.with(|loaded| loaded.set(true));
    CACHE.with(|cache| cache.borrow_mut().clear());
    FAILED.with(|failed| failed.borrow_mut().clear());
    keychain::clear(keychain::VALUES);
}

/// The choice of how long values are kept: one of [`KEEPS`].
fn keep_name(store: &Value) -> &'static str {
    let said = store["onePasswordKeep"].as_str().unwrap_or(DEFAULT_KEEP);
    KEEPS
        .iter()
        .find(|(name, _)| *name == said)
        .map_or(DEFAULT_KEEP, |(name, _)| name)
}

/// How long a value read from 1Password is used, in seconds; `None`,
/// until the service restarts.
fn keep_of(store: &Value) -> Option<u64> {
    let name = keep_name(store);
    KEEPS
        .iter()
        .find(|(said, _)| *said == name)
        .and_then(|(_, secs)| *secs)
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_secs())
}

/// Whether a value read at `at` may still be used.
fn fresh_enough(at: u64, keep: Option<u64>) -> bool {
    keep.is_none_or(|keep| now_secs().saturating_sub(at) < keep)
}

/// The values the Keychain keeps, brought into memory once per service;
/// none (and the Keychain's cleared) when they are kept until restart.
fn load_kept(keep: Option<u64>) {
    if LOADED.with(|loaded| loaded.replace(true)) {
        return;
    }
    if keep.is_none() {
        keychain::clear(keychain::VALUES);
        return;
    }
    let Some(Value::Object(kept)) = keychain::load(keychain::VALUES)
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    else {
        return;
    };
    CACHE.with(|cache| {
        let mut cache = cache.borrow_mut();
        for (key, said) in kept {
            if let (Some(value), Some(at)) = (said["value"].as_str(), said["readAt"].as_u64())
                && fresh_enough(at, keep)
            {
                cache.entry(key).or_insert((value.to_owned(), at));
            }
        }
    });
}

/// What is in memory written to the Keychain, those still fresh enough;
/// the Keychain cleared when values are kept until restart or none are.
fn save_kept(keep: Option<u64>) {
    load_kept(keep);
    if keep.is_none() {
        keychain::clear(keychain::VALUES);
        return;
    }
    let kept: serde_json::Map<String, Value> = CACHE.with(|cache| {
        cache
            .borrow()
            .iter()
            .filter(|(_, (_, at))| fresh_enough(*at, keep))
            .map(|(key, (value, at))| (key.clone(), json!({"value":value,"readAt":at})))
            .collect()
    });
    if kept.is_empty() {
        keychain::clear(keychain::VALUES);
    } else if let Ok(bytes) = serde_json::to_vec(&kept)
        && let Err(error) = keychain::save(keychain::VALUES, &bytes)
    {
        eprintln!("Keeping 1Password values in the Keychain: {error}");
    }
}

/// The login Keychain's items: one keeps values read from 1Password
/// between restarts (as JSON), one a service account's token. Each a
/// generic password owned by this program: no other app reads it without
/// asking the user. Only in a release build: a debug one is signed anew by
/// every compile, so macOS takes each for another program and asks for the
/// login password over what the last one kept.
#[cfg(all(target_os = "macos", not(debug_assertions), not(test)))]
mod keychain {
    use security_framework::passwords::{
        PasswordOptions, delete_generic_password, generic_password, set_generic_password,
    };

    pub const VALUES: &str = "Aries: values read from 1Password";
    pub const TOKEN: &str = "Aries: 1Password service account";
    const ACCOUNT: &str = "aries-service";

    pub fn load(item: &str) -> Option<Vec<u8>> {
        generic_password(PasswordOptions::new_generic_password(item, ACCOUNT)).ok()
    }

    pub fn save(item: &str, bytes: &[u8]) -> Result<(), String> {
        set_generic_password(item, ACCOUNT, bytes).map_err(|error| error.to_string())
    }

    pub fn clear(item: &str) {
        let _ = delete_generic_password(item, ACCOUNT);
    }
}

/// Elsewhere, no Keychain: values last until the service restarts, and a
/// service account cannot be set. In tests and a Mac's debug build, a
/// stand-in in memory.
#[cfg(not(all(target_os = "macos", not(debug_assertions), not(test))))]
mod keychain {
    use std::{cell::RefCell, collections::HashMap};

    pub const VALUES: &str = "values";
    pub const TOKEN: &str = "token";

    thread_local! {
        pub static KEPT: RefCell<HashMap<String, Vec<u8>>> = RefCell::new(HashMap::new());
    }

    pub fn load(item: &str) -> Option<Vec<u8>> {
        KEPT.with(|kept| kept.borrow().get(item).cloned())
    }

    pub fn save(item: &str, bytes: &[u8]) -> Result<(), String> {
        if !cfg!(any(test, all(target_os = "macos", debug_assertions))) {
            return Err("There is no Keychain here".into());
        }
        KEPT.with(|kept| kept.borrow_mut().insert(item.to_owned(), bytes.to_vec()));
        Ok(())
    }

    pub fn clear(item: &str) {
        KEPT.with(|kept| kept.borrow_mut().remove(item));
    }
}

/// Why `reference` could not be read, when that was under
/// [`RETRY_AFTER`] ago.
fn failed_lately(account: Option<&str>, reference: &str) -> Option<String> {
    FAILED.with(|failed| {
        failed
            .borrow()
            .get(&cache_key(account, reference))
            .filter(|(_, when)| when.elapsed() < RETRY_AFTER)
            .map(|(why, _)| why.clone())
    })
}

/// Whether op's complaint is about reading at all (the unlock refused or
/// never answered, the app or op missing), not about one reference:
/// asking again for the next reference would only bring the prompt back.
fn refused_whole(error: &str) -> bool {
    let error = error.to_lowercase();
    [
        "authoriz",
        "dismiss",
        "denied",
        "cancel",
        "locked",
        "did not answer in time",
        "couldn't connect",
        "connecting to desktop app",
        "not installed",
        "sign in",
        "signed in",
        // A service account over its hourly allowance.
        "too many requests",
        "rate limit",
    ]
    .iter()
    .any(|word| error.contains(word))
}

/// The account `var` is read from: its own, else the default.
fn account_for(store: &Value, var: &Value) -> Option<String> {
    var["account"]
        .as_str()
        .filter(|account| !account.is_empty())
        .map(str::to_owned)
        .or_else(|| account_of(store))
}

/// The account `var` is read from here: none with a service account,
/// which reads only its own vaults, whatever account it was picked in.
fn reading_account(store: &Value, var: &Value) -> Option<String> {
    if service_token().is_some() {
        None
    } else {
        account_for(store, var)
    }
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
pub(crate) fn set(home: &Path, request: &Value) -> Result<(), String> {
    let name = request["name"].as_str().map(str::trim).unwrap_or_default();
    if let Some(why) = refused(name) {
        return Err(format!("{name}: {why}"));
    }
    let given_account = account_given(&request["account"])?;
    let previous = request["previous"].as_str().unwrap_or(name);
    let mut store = read_store(home).map_err(|error| error.to_string())?;
    let keep = keep_of(&store);
    let before = store["vars"]
        .as_array()
        .and_then(|vars| vars.iter().find(|var| var["name"] == previous))
        .map(|var| {
            (
                account_for(&store, var),
                reading_account(&store, var),
                var["account"].clone(),
                var["secret"] == true,
            )
        });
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
    let next_secret = request["secret"] == true;
    // Confidentiality invariant: flipping an existing non-reference secret to plain
    // without supplying a new value would expose the stored secret in the next `env/list`.
    if request["value"].as_str().is_none()
        && before
            .as_ref()
            .is_some_and(|(_, _, _, was_secret)| *was_secret)
        && !next_secret
        && !is_reference(&value)
    {
        return Err("Provide a new value to make a secret visible".into());
    }
    if value.contains('\0') {
        return Err("A value cannot hold a NUL character".into());
    }
    if value.starts_with("op://") && !is_reference(&value) {
        return Err("Use a 1Password reference like op://vault/item/field".into());
    }
    if value.starts_with(ENVIRONMENT_SCHEME) && !is_reference(&value) {
        return Err("Not a secret of a 1Password Environment".into());
    }
    let mut entry = json!({"name":name,"value":value,"secret":next_secret});
    // An Environment's secret: the Environment's name, to show it by.
    if environment_reference(&value).is_some() {
        let given = request["environment"]
            .as_str()
            .map(|name| name.trim().chars().take(200).collect::<String>());
        let kept = at
            .filter(|at| request["value"].is_null() || vars[*at]["value"] == value.as_str())
            .and_then(|at| vars[at]["environment"].as_str().map(str::to_owned));
        if let Some(environment) = given.or(kept).filter(|name| !name.is_empty()) {
            entry["environment"] = json!(environment);
        }
    }
    let account = if request.get("account").is_none() && request["value"].is_null() {
        before
            .as_ref()
            .map(|(_, _, own, _)| own.clone())
            .unwrap_or_default()
    } else {
        json!(given_account)
    };
    if is_reference(&value) && !account.is_null() {
        entry["account"] = account;
    }
    match at {
        Some(at) => {
            // Load Keychain cache BEFORE forgetting so post-restart edits never resurrect old values.
            load_kept(keep);
            let old_val = vars[at]["value"].as_str().unwrap_or_default().to_owned();
            if let Some((acct, read_acct, _, _)) = before {
                forget(acct.as_deref(), &old_val);
                if read_acct != acct {
                    forget(read_acct.as_deref(), &old_val);
                }
            }
            vars[at] = entry;
            save_kept(keep);
        }
        None => vars.push(entry),
    }
    write_store(home, &store).map_err(|error| error.to_string())
}

pub(crate) fn remove(home: &Path, name: &str) -> Result<(), String> {
    let mut store = read_store(home).map_err(|error| error.to_string())?;
    let keep = keep_of(&store);
    let accounts = store["vars"]
        .as_array()
        .and_then(|vars| vars.iter().find(|var| var["name"] == name))
        .map(|var| (account_for(&store, var), reading_account(&store, var)));
    let vars = store["vars"].as_array_mut().expect("an array");
    if let Some(at) = vars.iter().position(|var| var["name"] == name) {
        load_kept(keep);
        let old_val = vars[at]["value"].as_str().unwrap_or_default().to_owned();
        if let Some((acct, read_acct)) = accounts {
            forget(acct.as_deref(), &old_val);
            if read_acct != acct {
                forget(read_acct.as_deref(), &old_val);
            }
        }
        vars.remove(at);
        save_kept(keep);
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

/// Where the 1Password CLI is: the copy Aries installed itself
/// (`install_op`, asked for here, so it goes over an older one of the
/// Mac's), else on the `PATH`, else where its installers put it.
fn op_program(home: Option<&Path>) -> PathBuf {
    home.map(|home| home.join("bin"))
        .into_iter()
        .chain(
            std::env::var_os("PATH")
                .into_iter()
                .flat_map(|path| std::env::split_paths(&path).collect::<Vec<_>>()),
        )
        .chain(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from))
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

/// The newest 1Password CLI's version, as 1Password's update feed says.
async fn newest_op() -> Result<String, String> {
    let feed = run_tool("curl", CURL.iter().chain([&OP_FEED]))
        .await
        .map_err(|error| format!("Could not ask 1Password for the latest op: {error}"))?;
    serde_json::from_str::<Value>(&feed)
        .ok()
        .and_then(|feed| feed["version"].as_str().map(str::to_owned))
        .filter(|v| !v.is_empty() && v.chars().all(|c| c.is_ascii_digit() || c == '.'))
        .ok_or_else(|| "1Password did not say which op is the latest".to_owned())
}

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
    let version = newest_op().await?;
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
    #[cfg(unix)]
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
    run_op_given(program, args, None).await
}

/// `run_op`, with `input` on op's standard input (`op item get -` reads
/// the items to get from there).
async fn run_op_given(
    program: &Path,
    args: &[String],
    input: Option<&str>,
) -> Result<String, String> {
    let token = service_token();
    let mut tries = 0;
    loop {
        tries += 1;
        match run_op_once(program, args, input, token.as_deref()).await {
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

/// op run once; with `token`, as that service account (no app, no
/// account of the user's: what it reads is its own vaults').
async fn run_op_once(
    program: &Path,
    args: &[String],
    input: Option<&str>,
    token: Option<&str>,
) -> Result<String, String> {
    use tokio::io::AsyncWriteExt;
    // `--cache=false`: the `op` daemon waits on prompts nobody sees when
    // asked by a program with no terminal.
    let mut command = tokio::process::Command::new(program);
    command.arg("--cache=false");
    // A Connect server set in the service's environment would come first.
    command
        .env_remove("OP_CONNECT_HOST")
        .env_remove("OP_CONNECT_TOKEN");
    match token {
        Some(token) => {
            command
                .env("OP_SERVICE_ACCOUNT_TOKEN", token)
                .args(args.iter().filter(|arg| !arg.starts_with("--account")));
        }
        // Read through the app, as the user chose, whatever the service inherited.
        None => {
            command.env_remove("OP_SERVICE_ACCOUNT_TOKEN").args(args);
        }
    }
    command
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let run = async {
        let mut child = command.spawn()?;
        if let (Some(input), Some(mut stdin)) = (input, child.stdin.take()) {
            // Closed after: op reads to the end.
            stdin.write_all(input.as_bytes()).await?;
        }
        child.wait_with_output().await
    };
    let output = match tokio::time::timeout(READ_TIMEOUT, run).await {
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

/// Reads `references` together (one unlock for all): an Environment's
/// secrets all at once, items' fields with one `op inject`, else one at a
/// time.
async fn read_all(
    program: &Path,
    account: Option<&str>,
    references: &[&str],
) -> Vec<Result<String, String>> {
    let mut read: Vec<Option<Result<String, String>>> = vec![None; references.len()];
    let mut environments: Vec<&str> = Vec::new();
    for reference in references {
        if let Some((environment, _)) = environment_reference(reference)
            && !environments.contains(&environment)
        {
            environments.push(environment);
        }
    }
    for environment in environments {
        let secrets = environment_secrets(program, account, environment, true).await;
        for (at, reference) in references.iter().enumerate() {
            let Some((of, name)) = environment_reference(reference) else {
                continue;
            };
            if of != environment {
                continue;
            }
            read[at] = Some(match &secrets {
                Ok(secrets) => secrets
                    .iter()
                    .find(|secret| secret["name"] == name)
                    .and_then(|secret| secret["value"].as_str())
                    .map(str::to_owned)
                    .ok_or_else(|| format!("{name} is not in this 1Password Environment")),
                Err(error) => Err(error.clone()),
            });
        }
    }
    let items: Vec<&str> = references
        .iter()
        .zip(&read)
        .filter(|(_, read)| read.is_none())
        .map(|(reference, _)| *reference)
        .collect();
    let mut fields = read_fields(program, account, &items).await.into_iter();
    read.into_iter()
        .map(|read| {
            read.or_else(|| fields.next())
                .unwrap_or_else(|| Err("1Password could not be read".into()))
        })
        .collect()
}

/// An Environment's secrets (`name`, `concealed`), with their values
/// when `reveal` (to set them for an agent, never to tell a client).
async fn environment_secrets(
    program: &Path,
    account: Option<&str>,
    environment: &str,
    reveal: bool,
) -> Result<Vec<Value>, String> {
    if environment.starts_with('-') {
        return Err("No Environment given".into());
    }
    let mut args = vec![
        "environment".to_owned(),
        "secret".to_owned(),
        "list".to_owned(),
        environment.to_owned(),
        "--format=json".to_owned(),
    ];
    if reveal {
        args.push("--reveal".to_owned());
    }
    args.extend(account_args(account));
    Ok(items_said(&run_op(program, &args).await?, "name"))
}

/// Items' fields by their references: together (one unlock for all),
/// else one at a time.
async fn read_fields(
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
            match run_op(program, &args).await {
                Ok(out) => {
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
                // Refused as a whole: one at a time would ask once each.
                Err(error) if refused_whole(&error) => {
                    return references.iter().map(|_| Err(error.clone())).collect();
                }
                Err(_) => {}
            }
        }
    }
    let mut values = Vec::new();
    let mut refused: Option<String> = None;
    for reference in references {
        if let Some(error) = &refused {
            values.push(Err(error.clone()));
            continue;
        }
        let mut args = vec!["read".to_owned(), "--no-newline".to_owned()];
        args.extend(account_args(account));
        args.push((*reference).to_owned());
        let read = run_op(program, &args).await;
        if let Err(error) = &read
            && refused_whole(error)
        {
            refused = Some(error.clone());
        }
        values.push(read);
    }
    values
}

/// The values of `references` (name, reference): from memory when read
/// before, else from 1Password. One that cannot be read is left out,
/// and the reason given by name.
pub async fn resolve(home: Option<&Path>, references: &References) -> (Vars, Vars) {
    let keep = home
        .and_then(|home| read_store(home).ok())
        .map_or(Some(DAY), |store| keep_of(&store));
    resolve_each(&op_program(home), references, false, keep).await
}

/// `references` read account by account.
async fn resolve_each(
    program: &Path,
    references: &References,
    fresh: bool,
    keep: Option<u64>,
) -> (Vars, Vars) {
    // A service account reads them all, whichever account each was picked in.
    let collapsed: References;
    let references = if service_token().is_some() {
        collapsed = references
            .iter()
            .map(|(name, reference, _)| (name.clone(), reference.clone(), None))
            .collect();
        &collapsed
    } else {
        references
    };
    let mut accounts: Vec<&Option<String>> = Vec::new();
    for (_, _, account) in references {
        if !accounts.contains(&account) {
            accounts.push(account);
        }
    }
    let batch_gen = CACHE_GEN.with(Cell::get);
    let (mut values, mut failed) = (Vec::new(), Vec::new());
    for account in accounts {
        let these: Vars = references
            .iter()
            .filter(|(_, _, of)| of == account)
            .map(|(name, reference, _)| (name.clone(), reference.clone()))
            .collect();
        let (read, not) =
            resolve_with_gen(program, &these, account.as_deref(), fresh, keep, batch_gen).await;
        values.extend(read);
        failed.extend(not);
    }
    (values, failed)
}

#[cfg(test)]
async fn resolve_with(
    program: &Path,
    references: &[(String, String)],
    account: Option<&str>,
    fresh: bool,
    keep: Option<u64>,
) -> (Vec<(String, String)>, Vec<(String, String)>) {
    let gen_before = CACHE_GEN.with(Cell::get);
    resolve_with_gen(program, references, account, fresh, keep, gen_before).await
}

async fn resolve_with_gen(
    program: &Path,
    references: &[(String, String)],
    account: Option<&str>,
    fresh: bool,
    keep: Option<u64>,
    batch_gen: u64,
) -> (Vec<(String, String)>, Vec<(String, String)>) {
    load_kept(keep);
    // Read within how long the user keeps values; older, read again.
    let cached = |reference: &str| {
        CACHE.with(|cache| {
            cache
                .borrow()
                .get(&cache_key(account, reference))
                .filter(|(_, at)| fresh_enough(*at, keep))
                .map(|(value, _)| value.clone())
        })
    };
    let (mut values, mut failed) = (Vec::new(), Vec::new());
    if references.is_empty() {
        return (values, failed);
    }
    let lock = READING.with(Rc::clone);
    let _reading = lock.lock().await;
    let mut wanted: Vec<&str> = Vec::new();
    let mut errors: HashMap<&str, String> = HashMap::new();
    for (_, reference) in references {
        if (!fresh && cached(reference).is_some()) || wanted.contains(&reference.as_str()) {
            continue;
        }
        // Failed lately: not asked again until it is due, or checked.
        match failed_lately(account, reference).filter(|_| !fresh) {
            Some(why) => {
                errors.insert(reference, why);
            }
            None => wanted.push(reference),
        }
    }
    let asked = !wanted.is_empty();
    if asked {
        if CACHE_GEN.with(Cell::get) != batch_gen {
            for reference in &wanted {
                errors.insert(
                    reference,
                    "1Password settings changed while reading".to_owned(),
                );
            }
        } else {
            let read_results = read_all(program, account, &wanted).await;
            if CACHE_GEN.with(Cell::get) != batch_gen {
                for reference in &wanted {
                    errors.insert(
                        reference,
                        "1Password settings changed while reading".to_owned(),
                    );
                }
            } else {
                for (reference, read) in wanted.iter().zip(read_results) {
                    let key = cache_key(account, reference);
                    let error = match read {
                        Ok(value) if !value.is_empty() => {
                            FAILED.with(|failed| failed.borrow_mut().remove(&key));
                            CACHE.with(|cache| cache.borrow_mut().insert(key, (value, now_secs())));
                            continue;
                        }
                        Ok(_) => "This field is empty in 1Password".to_owned(),
                        Err(error) => error,
                    };
                    FAILED.with(|failed| {
                        failed
                            .borrow_mut()
                            .insert(key, (error.clone(), Instant::now()))
                    });
                    errors.insert(reference, error);
                }
                save_kept(keep);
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
    // A service account is in one account, and has no other to choose.
    if service_token().is_some() {
        return Ok(json!({"accounts":[],"selected":null,"serviceAccount":true}));
    }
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
            forget_all();
            save_kept(keep_of(&now));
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
                "tags":item["tags"].as_array().cloned().unwrap_or_default(),
                "vault":{"id":item["vault"]["id"],"name":item["vault"]["name"]}})
        })
        .collect();
    items.sort_by_key(|item| item["title"].as_str().unwrap_or_default().to_lowercase());
    Ok(json!({"items":items}))
}

/// An item's fields, each with its secret reference: labels, never values
/// (what op says of them stays here). Given `items` (each an `itemId` and
/// `vaultId`), those of each, asked of op together: one unlock for all.
async fn op_fields(program: &Path, store: &Value, request: &Value) -> Result<Value, String> {
    if let Some(wanted) = request["items"].as_array() {
        return op_fields_of_many(program, store, request, wanted).await;
    }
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

/// The 1Password Environments of the account chosen, to pick from: their
/// names and ids.
async fn op_environments(program: &Path, store: &Value, request: &Value) -> Result<Value, String> {
    let mut args = vec![
        "environment".to_owned(),
        "list".to_owned(),
        "--format=json".to_owned(),
    ];
    args.extend(account_args(picking_from(store, request)?.as_deref()));
    let mut environments: Vec<Value> = items_said_by_id(&run_op(program, &args).await?)
        .into_iter()
        .map(|environment| json!({"id":environment["id"],"name":environment["name"]}))
        .collect();
    environments.sort_by_key(|e| e["name"].as_str().unwrap_or_default().to_lowercase());
    Ok(json!({"environments":environments}))
}

/// An Environment's secrets, to pick from: names and how each is read
/// from here, never a value (one not concealed is said by op, and left
/// here).
async fn op_environment(program: &Path, store: &Value, request: &Value) -> Result<Value, String> {
    let environment = op_id(&request["environmentId"], "Environment")?;
    let account = picking_from(store, request)?;
    let secrets: Vec<Value> = environment_secrets(program, account.as_deref(), &environment, false)
        .await?
        .into_iter()
        .filter_map(|secret| {
            let name = secret["name"].as_str()?;
            let reference = format!("{ENVIRONMENT_SCHEME}{environment}/{name}");
            is_reference(&reference).then(|| {
                json!({"name":name,"concealed":secret["concealed"] != false,"reference":reference})
            })
        })
        .collect();
    Ok(json!({"environmentId":environment,"secrets":secrets}))
}

/// Where Homebrew is, when it is.
fn brew_program() -> Option<PathBuf> {
    ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]
        .into_iter()
        .map(PathBuf::from)
        .find(|brew| brew.is_file())
}

/// The 1Password CLI here: whether it is, its version, whether it knows
/// Environments (2.42 on), and how it is updated (`brew` when Homebrew
/// put it there, or would; else 1Password's installer, `pkg`).
async fn op_status(program: &Path) -> Value {
    let version = run_op(program, &["--version".to_owned()])
        .await
        .ok()
        .map(|out| out.trim().to_owned());
    let environments = version.is_some()
        && run_op(
            program,
            &["environment".into(), "list".into(), "--help".into()],
        )
        .await
        .is_ok();
    let by_brew = match &version {
        Some(_) => fs::canonicalize(program)
            .is_ok_and(|path| path.to_string_lossy().contains("/Caskroom/")),
        None => brew_program().is_some(),
    };
    json!({
        "installed": version.is_some(),
        "version": version,
        "environments": environments,
        "via": if by_brew { "brew" } else { "aries" },
    })
}

/// How long installing the CLI may take: Homebrew updating itself first.
const INSTALL_TIMEOUT: Duration = Duration::from_secs(600);

/// What a program run to install the CLI said, or its complaint.
async fn run_installing(
    program: &Path,
    args: &[&str],
    envs: &[(&str, &str)],
) -> Result<String, String> {
    let mut command = tokio::process::Command::new(program);
    command
        .args(args)
        .envs(envs.iter().copied())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(INSTALL_TIMEOUT, command.output())
        .await
        .map_err(|_| "Installing the 1Password CLI took too long".to_owned())?
        .map_err(|error| error.to_string())?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
    }
    let said = String::from_utf8_lossy(&output.stderr);
    let line = said
        .lines()
        .map(str::trim)
        .rfind(|line| !line.is_empty())
        .unwrap_or_default();
    Err(if line.is_empty() {
        format!("Could not install the 1Password CLI ({})", output.status)
    } else {
        line.chars().take(300).collect()
    })
}

/// Brings the 1Password CLI here up to its newest, or installs it: by
/// Homebrew when it put it there; else into the service's own `bin`, from
/// 1Password's downloads (`install_op`), which goes over the Mac's.
async fn op_update(program: &Path, home: &Path) -> Result<Value, String> {
    // The tests' stand-in for Homebrew and 1Password's downloads: nothing
    // of the Mac's is touched.
    if let Some(stand_in) = std::env::var_os("ARIES_OP_UPDATE") {
        run_installing(Path::new(&stand_in), &[], &[]).await?;
        return Ok(op_status(&op_program(Some(home))).await);
    }
    let status = op_status(program).await;
    if status["via"] == "brew"
        && let Some(brew) = brew_program()
    {
        run_installing(
            &brew,
            &["upgrade", "--cask", "1password-cli"],
            &[("HOMEBREW_NO_ENV_HINTS", "1"), ("NONINTERACTIVE", "1")],
        )
        .await?;
    } else if status["version"].as_str() != Some(newest_op().await?.as_str()) {
        install_op(home).await?;
    }
    Ok(op_status(&op_program(Some(home))).await)
}

/// How many items may be asked for at once.
const MANY_ITEMS: usize = 200;

/// The fields of several items, in the order asked: from one `op item get
/// -` given them all; when op cannot take them together, one at a time.
async fn op_fields_of_many(
    program: &Path,
    store: &Value,
    request: &Value,
    wanted: &[Value],
) -> Result<Value, String> {
    if wanted.is_empty() || wanted.len() > MANY_ITEMS {
        return Err(format!("Between 1 and {MANY_ITEMS} items, please"));
    }
    let mut asked = Vec::new();
    for item in wanted {
        asked.push(json!({"id":op_id(&item["itemId"], "item")?,
            "vault":{"id":op_id(&item["vaultId"], "vault")?}}));
    }
    let account = account_args(picking_from(store, request)?.as_deref());
    let mut args = vec![
        "item".to_owned(),
        "get".to_owned(),
        "-".to_owned(),
        "--format=json".to_owned(),
    ];
    args.extend(account.clone());
    // Refused or not unlocked, it would be again one at a time: op's
    // complaint is the answer.
    let mut got = items_said_by_id(
        &run_op_given(
            program,
            &args,
            Some(&Value::Array(asked.clone()).to_string()),
        )
        .await?,
    );
    if got.len() != asked.len() {
        got.clear();
        for item in &asked {
            let mut args = vec![
                "item".to_owned(),
                "get".to_owned(),
                item["id"].as_str().unwrap_or_default().to_owned(),
                "--format=json".to_owned(),
                "--vault".to_owned(),
                item["vault"]["id"].as_str().unwrap_or_default().to_owned(),
            ];
            args.extend(account.clone());
            got.push(parse_op(&run_op(program, &args).await?)?);
        }
    }
    // In the order asked, whatever order op said them in.
    let position = |item: &Value| asked.iter().position(|a| a["id"] == item["id"]);
    got.sort_by_key(|item| position(item).unwrap_or(usize::MAX));
    Ok(json!({"items":got.iter().map(|got| json!({
        "item":{"id":got["id"],"title":got["title"],"vault":{"id":got["vault"]["id"],"name":got["vault"]["name"]}},
        "fields":fields_of(got),
    })).collect::<Vec<_>>()}))
}

fn items_said_by_id(out: &str) -> Vec<Value> {
    items_said(out, "id")
}

/// What op said, one JSON object after another (or a list of them),
/// those with a `key`.
fn items_said(out: &str, key: &str) -> Vec<Value> {
    serde_json::Deserializer::from_str(out)
        .into_iter::<Value>()
        .map_while(Result::ok)
        .flat_map(|said| match said {
            Value::Array(items) => items,
            item => vec![item],
        })
        .filter(|item| item[key].is_string())
        .collect()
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

/// Sets several at once (from a 1Password item): all are validated up front
/// and committed atomically in a single store write + single Keychain flush.
pub(crate) fn import(home: &Path, request: &Value) -> Result<(), String> {
    let incoming = request["vars"].as_array().ok_or("No variables given")?;
    let mut names = Vec::with_capacity(incoming.len());
    let mut validated: Vec<(String, String, bool, Option<String>, Option<String>)> =
        Vec::with_capacity(incoming.len());
    for var in incoming {
        let name = var["name"].as_str().map(str::trim).unwrap_or_default();
        if let Some(why) = refused(name) {
            return Err(format!("{name}: {why}"));
        }
        if names.contains(&name) {
            return Err(format!("{name} is given twice"));
        }
        let value = var["value"]
            .as_str()
            .filter(|v| !v.is_empty() && !v.contains('\0'))
            .ok_or_else(|| format!("{name} needs a value"))?;
        if value.starts_with("op://") && !is_reference(value) {
            return Err("Use a 1Password reference like op://vault/item/field".into());
        }
        if value.starts_with(ENVIRONMENT_SCHEME) && !is_reference(value) {
            return Err("Not a secret of a 1Password Environment".into());
        }
        let acct = account_given(&var["account"])?;
        let env_label = var["environment"]
            .as_str()
            .map(|n| n.trim().chars().take(200).collect::<String>())
            .filter(|n| !n.is_empty());
        let secret = var["secret"] != false;
        names.push(name);
        validated.push((name.to_owned(), value.to_owned(), secret, acct, env_label));
    }

    let mut store = read_store(home).map_err(|error| error.to_string())?;
    let keep = keep_of(&store);
    let mut touched_existing = false;
    let mut to_forget: Vec<(Option<String>, Option<String>, String)> = Vec::new();
    for (name, _, _, _, _) in &validated {
        if let Some(existing) = store["vars"]
            .as_array()
            .and_then(|arr| arr.iter().find(|v| v["name"] == name.as_str()))
        {
            touched_existing = true;
            to_forget.push((
                account_for(&store, existing),
                reading_account(&store, existing),
                existing["value"].as_str().unwrap_or_default().to_owned(),
            ));
        }
    }
    if touched_existing {
        load_kept(keep);
        for (acct, read_acct, old_val) in to_forget {
            forget(acct.as_deref(), &old_val);
            if read_acct != acct {
                forget(read_acct.as_deref(), &old_val);
            }
        }
    }
    let vars = store["vars"].as_array_mut().expect("an array");
    for (name, value, secret, acct, env_label) in validated {
        let mut entry = json!({"name": name, "value": value, "secret": secret});
        if environment_reference(&value).is_some()
            && let Some(env_name) = env_label
        {
            entry["environment"] = json!(env_name);
        }
        if is_reference(&value)
            && let Some(a) = acct
        {
            entry["account"] = json!(a);
        }
        if let Some(at) = vars.iter().position(|v| v["name"] == name.as_str()) {
            vars[at] = entry;
        } else {
            vars.push(entry);
        }
    }
    if touched_existing {
        save_kept(keep);
    }
    write_store(home, &store).map_err(|error| error.to_string())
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
/// value), `op/accounts`, `op/items`, `op/fields`, `op/environments`,
/// `op/environment` to pick from 1Password (names and references, never
/// values); `op/status`, `op/update` (and `op/install`) for the CLI
/// itself; and `agents`, `agents/import` to bring over what an agent was
/// given in its own settings (names only, the values read here).
/// Reads 1Password with a service account from now on (`token`, checked
/// first by listing the vaults it reads), or through the app again
/// (`token` null). The token goes to the Keychain, never `env.json` nor
/// back to a client; what was read the other way is forgotten.
async fn service_account(program: &Path, home: &Path, request: &Value) -> Result<Value, String> {
    let token = request["token"].as_str().map(str::trim).unwrap_or_default();
    let mut store = read_store(home).map_err(|error| error.to_string())?;
    if token.is_empty() {
        keychain::clear(keychain::TOKEN);
        TOKEN.with(|kept| *kept.borrow_mut() = Some(None));
        if let Some(store) = store.as_object_mut() {
            store.remove("onePasswordServiceAccount");
        }
    } else {
        if !is_token(token) {
            return Err(
                "A service account's token starts with ops_: copy it whole from 1Password".into(),
            );
        }
        let args = ["vault", "list", "--format=json"].map(str::to_owned);
        let out = run_op_once(program, &args, None, Some(token))
            .await
            .map_err(|error| format!("1Password did not take this token: {error}"))?;
        let mut vaults: Vec<String> = parse_op(&out)?
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|vault| vault["name"].as_str().map(str::to_owned))
            .collect();
        vaults.sort_by_key(|name| name.to_lowercase());
        if vaults.is_empty() {
            return Err(
                "This service account reads no vault: give it one in 1Password first".into(),
            );
        }
        keychain::save(keychain::TOKEN, token.as_bytes())
            .map_err(|error| format!("Could not keep the token in the Keychain: {error}"))?;
        TOKEN.with(|kept| *kept.borrow_mut() = Some(Some(token.to_owned())));
        store["onePasswordServiceAccount"] = json!({"vaults":vaults});
    }
    forget_all();
    write_store(home, &store).map_err(|error| error.to_string())?;
    save_kept(keep_of(&store));
    Ok(shown(&store))
}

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
        "env/op/status" => op_status(program).await,
        "env/op/service-account" => service_account(program, &home, request).await?,
        "env/op/update" => op_update(program, &home).await?,
        "env/op/environments" => {
            op_environments(
                program,
                &read_store(&home).map_err(|e| e.to_string())?,
                request,
            )
            .await?
        }
        "env/op/environment" => {
            op_environment(
                program,
                &read_store(&home).map_err(|e| e.to_string())?,
                request,
            )
            .await?
        }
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
            if request.get("onePasswordAccount").is_some() {
                store["onePasswordAccount"] = json!(account_given(&request["onePasswordAccount"])?);
                forget_all();
            }
            if let Some(keep) = request.get("onePasswordKeep") {
                let keep = keep.as_str().unwrap_or_default();
                if !KEEPS.iter().any(|(name, _)| *name == keep) {
                    return Err(format!("Not a choice of how long to keep: {keep}"));
                }
                if store["onePasswordKeep"].as_str() != Some(keep) {
                    store["onePasswordKeep"] = json!(keep);
                    bump_cache_gen();
                }
            }
            write_store(&home, &store).map_err(|error| error.to_string())?;
            save_kept(keep_of(&store));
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
                let one = vec![(name.to_owned(), value, reading_account(&store, var))];
                let (_, failed) = resolve_each(program, &one, true, keep_of(&store)).await;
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
mod tests;
