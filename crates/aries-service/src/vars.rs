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
            let (values, failed) =
                resolve_with(&program, &refs, Some("acct"), false, Some(7 * DAY)).await;
            assert!(failed.is_empty(), "{failed:?}");
            assert_eq!(
                values,
                vec![("A".into(), "ALPHA".into()), ("B".into(), "BETA".into())]
            );
            // Kept: asked again, op is not.
            let calls = fs::read_to_string(&count).unwrap().lines().count();
            let (again, _) =
                resolve_with(&program, &refs, Some("acct"), false, Some(7 * DAY)).await;
            assert_eq!(again, values);
            assert_eq!(fs::read_to_string(&count).unwrap().lines().count(), calls);
            // One op cannot read is left out, with why.
            let bad = vec![("C".to_owned(), "op://v/item/missing".to_owned())];
            let (none, failed) =
                resolve_with(&program, &bad, Some("acct"), false, Some(7 * DAY)).await;
            assert!(none.is_empty());
            assert_eq!(failed[0].0, "C");
            assert!(failed[0].1.contains("item not found"), "{}", failed[0].1);
        });
    }

    #[cfg(unix)]
    #[test]
    fn a_reference_that_failed_is_not_asked_again_until_checked() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let count = dir.path().join("count");
        let program = dir.path().join("op");
        let script = format!(
            "#!/bin/sh\necho x >> '{}'\necho '[ERROR] 2026/12/09 10:00:00 item not found' >&2\nexit 1\n",
            count.display()
        );
        fs::write(&program, script).unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        let calls = || fs::read_to_string(&count).map_or(0, |text| text.lines().count());
        let bad = vec![("C".to_owned(), "op://v/gone/field".to_owned())];
        run(async {
            let (_, failed) =
                resolve_with(&program, &bad, Some("acct-f"), false, Some(7 * DAY)).await;
            assert_eq!(failed[0].1, "item not found");
            assert_eq!(calls(), 1);
            // A new conversation: told why again, 1Password not asked.
            let (_, failed) =
                resolve_with(&program, &bad, Some("acct-f"), false, Some(7 * DAY)).await;
            assert_eq!(failed[0].1, "item not found");
            assert_eq!(calls(), 1);
            assert_eq!(
                failed_lately(Some("acct-f"), "op://v/gone/field").as_deref(),
                Some("item not found")
            );
            // Checked from Settings: asked at once.
            resolve_with(&program, &bad, Some("acct-f"), true, Some(7 * DAY)).await;
            assert_eq!(calls(), 2);
            // Set again: forgotten.
            forget(Some("acct-f"), "op://v/gone/field");
            assert_eq!(failed_lately(Some("acct-f"), "op://v/gone/field"), None);
        });
    }

    #[cfg(unix)]
    #[test]
    fn a_refused_unlock_is_not_asked_once_per_reference() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let count = dir.path().join("count");
        let program = dir.path().join("op");
        let script = format!(
            "#!/bin/sh\necho \"$*\" >> '{}'\necho '[ERROR] authorization prompt dismissed, please try again' >&2\nexit 1\n",
            count.display()
        );
        fs::write(&program, script).unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        let refs = vec![
            ("A".to_owned(), "op://v/item/alpha".to_owned()),
            ("B".to_owned(), "op://v/item/beta".to_owned()),
            ("C".to_owned(), "op://v/item/gamma".to_owned()),
        ];
        run(async {
            let (values, failed) =
                resolve_with(&program, &refs, Some("acct-r"), false, Some(7 * DAY)).await;
            assert!(values.is_empty());
            assert_eq!(failed.len(), 3);
            assert!(
                failed.iter().all(|(_, why)| why.contains("dismissed")),
                "{failed:?}"
            );
            let asked = fs::read_to_string(&count).unwrap();
            assert_eq!(
                asked.lines().count(),
                1,
                "one prompt, no read per reference: {asked}"
            );
            assert!(asked.contains("inject"), "{asked}");
        });
    }

    /// A stand-in op that counts its calls and answers `inject` and `read`
    /// with each reference's last segment upper-cased.
    #[cfg(unix)]
    fn counting_op(dir: &Path) -> (PathBuf, PathBuf) {
        use std::os::unix::fs::PermissionsExt;
        let count = dir.join("count");
        let program = dir.join("op");
        let script = r#"#!/bin/sh
echo x >> 'COUNT'
for a; do last=$a; done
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
        (program, count)
    }

    /// The service started again: memory gone, the Keychain kept.
    fn restart() {
        CACHE.with(|cache| cache.borrow_mut().clear());
        FAILED.with(|failed| failed.borrow_mut().clear());
        LOADED.with(|loaded| loaded.set(false));
    }

    #[cfg(unix)]
    #[test]
    fn one_unlock_lasts_across_restarts_for_as_long_as_chosen() {
        let dir = tempfile::tempdir().unwrap();
        let (program, count) = counting_op(dir.path());
        let calls = || fs::read_to_string(&count).map_or(0, |text| text.lines().count());
        let refs = vec![("A".to_owned(), "op://v/item/alpha".to_owned())];
        let week = Some(7 * DAY);
        run(async {
            restart();
            keychain::clear(keychain::VALUES);
            let (values, _) = resolve_with(&program, &refs, Some("acct-k"), false, week).await;
            assert_eq!(values, vec![("A".into(), "ALPHA".into())]);
            assert_eq!(calls(), 1);
            // Restarted (an update): read from the Keychain, 1Password not asked.
            restart();
            let (values, _) = resolve_with(&program, &refs, Some("acct-k"), false, week).await;
            assert_eq!(values, vec![("A".into(), "ALPHA".into())]);
            assert_eq!(calls(), 1);
            // Older than chosen: read again, once.
            CACHE.with(|cache| {
                for (_, at) in cache.borrow_mut().values_mut() {
                    *at -= 8 * DAY;
                }
            });
            save_kept(Some(30 * DAY));
            restart();
            resolve_with(&program, &refs, Some("acct-k"), false, week).await;
            assert_eq!(calls(), 2);
            resolve_with(&program, &refs, Some("acct-k"), false, week).await;
            assert_eq!(calls(), 2);
        });
    }

    #[cfg(unix)]
    #[test]
    fn kept_until_restart_never_reaches_the_keychain() {
        let dir = tempfile::tempdir().unwrap();
        let (program, count) = counting_op(dir.path());
        let calls = || fs::read_to_string(&count).map_or(0, |text| text.lines().count());
        let refs = vec![("B".to_owned(), "op://v/item/beta".to_owned())];
        run(async {
            restart();
            keychain::save(keychain::VALUES, b"{}").unwrap();
            resolve_with(&program, &refs, Some("acct-m"), false, None).await;
            assert_eq!(
                keychain::load(keychain::VALUES),
                None,
                "cleared, nothing written"
            );
            resolve_with(&program, &refs, Some("acct-m"), false, None).await;
            assert_eq!(calls(), 1, "kept in memory");
            restart();
            resolve_with(&program, &refs, Some("acct-m"), false, None).await;
            assert_eq!(calls(), 2, "asked again after a restart");
        });
    }

    #[test]
    fn how_long_to_keep_is_a_setting_of_its_own() {
        let home = tempfile::tempdir().unwrap();
        run(async {
            let ask = |fields: Value| {
                let request = request("env/settings", fields);
                let home = home.path().to_owned();
                async move { handle_with(Path::new("/nonexistent/op"), home, &request).await }
            };
            let said = ask(json!({"onePasswordAccount":"my.1password.com"}))
                .await
                .unwrap();
            assert_eq!(
                said["message"]["payload"]["onePasswordKeep"], "1d",
                "a day unless chosen"
            );
            let said = ask(json!({"onePasswordKeep":"30d"})).await.unwrap();
            let payload = &said["message"]["payload"];
            assert_eq!(payload["onePasswordKeep"], "30d");
            assert_eq!(
                payload["onePasswordAccount"], "my.1password.com",
                "the account left alone"
            );
            assert!(ask(json!({"onePasswordKeep":"forever"})).await.is_err());
        });
    }

    #[cfg(unix)]
    #[test]
    fn a_service_account_reads_without_the_app_or_an_account() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let said = dir.path().join("said");
        let program = dir.path().join("op");
        // A stand-in op: says which token it was run with and how, knows
        // one token only, and reads a reference as its last segment.
        let script = r#"#!/bin/sh
printf '%s|%s\n' "${OP_SERVICE_ACCOUNT_TOKEN:-app}" "$*" >> 'SAID'
case "$OP_SERVICE_ACCOUNT_TOKEN" in ''|ops_good) ;; *) echo '[ERROR] invalid service account token' >&2; exit 1;; esac
for a; do last=$a; done
case "$2 $3" in
"vault list") echo '[{"id":"v2","name":"Dev"},{"id":"v1","name":"Aries"}]' ;;
"account list") echo '[]' ;;
esac
case "$2" in
inject) perl -pe 's#\{\{ op://\S*/(\S+) \}\}#uc($1)#ge' "$last";;
read) printf '%s' "${last##*/}" | tr a-z A-Z;;
esac
"#;
        fs::write(
            &program,
            script.replace("SAID", &said.display().to_string()),
        )
        .unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        run(async {
            restart();
            let ask = |kind: &str, fields: Value| {
                let request = request(kind, fields);
                let (program, home) = (program.clone(), home.path().to_owned());
                async move { handle_with(&program, home, &request).await }
            };
            // Not a token, or one 1Password does not take: nothing kept.
            assert!(
                ask("env/op/service-account", json!({"token":"hunter2"}))
                    .await
                    .is_err()
            );
            let refused = ask("env/op/service-account", json!({"token":"ops_bad"})).await;
            assert!(
                refused
                    .unwrap_err()
                    .contains("invalid service account token")
            );
            assert_eq!(service_token(), None);
            assert_eq!(keychain::load(keychain::TOKEN), None);

            let set = ask("env/op/service-account", json!({"token":" ops_good "}))
                .await
                .unwrap();
            let payload = &set["message"]["payload"];
            assert_eq!(
                payload["onePasswordServiceAccount"]["vaults"],
                json!(["Aries", "Dev"])
            );
            assert!(
                !set.to_string().contains("ops_good"),
                "the token is never said back"
            );
            let store = fs::read_to_string(home.path().join(FILE)).unwrap();
            assert!(!store.contains("ops_good"), "nor written to env.json");
            assert_eq!(
                keychain::load(keychain::TOKEN).as_deref(),
                Some(&b"ops_good"[..])
            );

            // Read with it, whichever account a reference was picked in.
            let refs = vec![
                (
                    "A".to_owned(),
                    "op://Aries/item/alpha".to_owned(),
                    Some("A1".to_owned()),
                ),
                ("B".to_owned(), "op://Aries/item/beta".to_owned(), None),
            ];
            let (values, failed) = resolve_each(&program, &refs, false, Some(DAY)).await;
            assert!(failed.is_empty(), "{failed:?}");
            assert_eq!(
                values,
                vec![("A".into(), "ALPHA".into()), ("B".into(), "BETA".into())]
            );
            let accounts = ask("env/op/accounts", json!({})).await.unwrap();
            assert_eq!(accounts["message"]["payload"]["serviceAccount"], true);
            let lines = fs::read_to_string(&said).unwrap();
            let read: Vec<&str> = lines
                .lines()
                .filter(|line| line.contains("inject"))
                .collect();
            assert_eq!(read.len(), 1, "both together, once: {lines}");
            assert!(read[0].starts_with("ops_good|"), "{lines}");
            assert!(!read[0].contains("--account"), "{lines}");

            // Back to the app: the token gone, what it read forgotten.
            let back = ask("env/op/service-account", json!({"token":null}))
                .await
                .unwrap();
            assert_eq!(
                back["message"]["payload"]["onePasswordServiceAccount"],
                Value::Null
            );
            assert_eq!(keychain::load(keychain::TOKEN), None);
            assert!(CACHE.with(|cache| cache.borrow().is_empty()));
            let lines_before = fs::read_to_string(&said).unwrap().lines().count();
            resolve_each(&program, &refs, false, Some(DAY)).await;
            let lines = fs::read_to_string(&said).unwrap();
            assert!(
                lines
                    .lines()
                    .skip(lines_before)
                    .all(|line| line.starts_with("app|")),
                "{lines}"
            );
        });
    }

    #[test]
    fn settings_show_why_a_reference_could_not_be_read() {
        let key = cache_key(None, "op://v/shown/field");
        FAILED.with(|failed| {
            failed
                .borrow_mut()
                .insert(key, ("item not found".to_owned(), Instant::now()))
        });
        let store = json!({"vars":[
            {"name":"X","value":"op://v/shown/field"},
            {"name":"Y","value":"plain"}
        ]});
        let listed = shown(&store);
        assert_eq!(listed["vars"][0]["readError"], "item not found");
        assert_eq!(listed["vars"][1]["readError"], Value::Null);
        forget_all();
        assert_eq!(shown(&store)["vars"][0]["readError"], Value::Null);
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
    fn several_items_fields_are_asked_of_op_together() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("op");
        // Given its items on stdin, op says them one after another, in its
        // own order; the tags of each are listed.
        let script = r#"#!/bin/sh
printf '%s\n' "$*" >> 'ARGS'
case "$2 $3 $4" in
"item list --format=json") echo '[{"id":"i1","title":"SigNoz","tags":["aries"],"vault":{"id":"v1","name":"Private"}}]' ;;
"item get -") cat > 'STDIN'; printf '%s\n%s\n' \
 '{"id":"i2","title":"PostHog","vault":{"id":"v2","name":"Ops"},"fields":[{"id":"k","type":"CONCEALED","label":"api key","value":"SECRET-2","reference":"op://Ops/PostHog/api key"}]}' \
 '{"id":"i1","title":"SigNoz","vault":{"id":"v1","name":"Private"},"fields":[{"id":"t","type":"CONCEALED","label":"SIGNOZ_API_KEY","value":"SECRET-1","reference":"op://Private/SigNoz/SIGNOZ_API_KEY"}]}' ;;
*) exit 1 ;;
esac
"#;
        let args = dir.path().join("args");
        let stdin = dir.path().join("stdin");
        fs::write(
            &program,
            script
                .replace("ARGS", &args.display().to_string())
                .replace("STDIN", &stdin.display().to_string()),
        )
        .unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        let home = tempfile::tempdir().unwrap();
        run(async {
            let ask = |kind: &str, fields: Value| {
                let request = request(kind, fields);
                let (program, home) = (program.clone(), home.path().to_owned());
                async move { handle_with(&program, home, &request).await }
            };
            let items = ask("env/op/items", json!({})).await.unwrap();
            assert_eq!(
                items["message"]["payload"]["items"][0]["tags"],
                json!(["aries"])
            );
            let got = ask(
                "env/op/fields",
                json!({"items":[{"itemId":"i1","vaultId":"v1"},{"itemId":"i2","vaultId":"v2"}]}),
            )
            .await
            .unwrap()["message"]["payload"]
                .clone();
            let text = got.to_string();
            assert!(!text.contains("SECRET-"), "{text}");
            assert_eq!(
                got["items"][0]["item"]["title"], "SigNoz",
                "in the order asked"
            );
            assert_eq!(
                got["items"][1]["fields"][0]["reference"],
                "op://Ops/PostHog/api key"
            );
            let given: Value = serde_json::from_slice(&fs::read(&stdin).unwrap()).unwrap();
            assert_eq!(given[1], json!({"id":"i2","vault":{"id":"v2"}}));
            let asked = fs::read_to_string(&args).unwrap();
            assert_eq!(asked.matches("item get").count(), 1, "{asked}");
            // An id is never a flag; none, or too many, are refused.
            for items in [
                json!([{"itemId":"--help","vaultId":"v1"}]),
                json!([]),
                json!(vec![json!({"itemId":"i1","vaultId":"v1"}); MANY_ITEMS + 1]),
            ] {
                assert!(
                    ask("env/op/fields", json!({ "items": items }))
                        .await
                        .is_err()
                );
            }
        });
    }

    #[test]
    fn an_environment_s_secret_is_written_by_its_id_and_name() {
        assert_eq!(
            environment_reference("op-env://6ijsqfx/API_KEY"),
            Some(("6ijsqfx", "API_KEY"))
        );
        assert!(is_reference("op-env://6ijsqfx/API_KEY"));
        for not in [
            "op-env://",
            "op-env://6ij/",
            "op-env:///API_KEY",
            "op-env://-x/API_KEY",
            "op-env://6ij/A/B",
            "op-env://6ij sq/API_KEY",
        ] {
            assert!(!is_reference(not), "{not}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_environment_s_secrets_are_picked_by_name_and_read_together() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("op");
        let script = r#"#!/bin/sh
printf '%s\n' "$*" >> 'ARGS'
case "$*" in
*--version*) echo 2.43.0 ;;
*"environment list --help"*) ;;
*"environment list --format=json"*) echo '[{"id":"zz9","name":"Staging","content_version":3},{"id":"env1","name":"api","content_version":1}]' ;;
*"environment secret list env1 --format=json --reveal"*) echo '[{"name":"API_KEY","value":"SECRET-ENV-1","concealed":true},{"name":"LOG_LEVEL","value":"debug-plain","concealed":false}]' ;;
*"environment secret list env1 --format=json"*) echo '[{"name":"API_KEY","value":"","concealed":true},{"name":"LOG_LEVEL","value":"debug-plain","concealed":false}]' ;;
*) exit 1 ;;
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
            async move { handle_with(&program, home, &request).await }
        };
        run(async {
            let status =
                ask("env/op/status", json!({})).await.unwrap()["message"]["payload"].clone();
            assert_eq!(status["version"], "2.43.0");
            assert_eq!(status["environments"], true);
            let listed =
                ask("env/op/environments", json!({})).await.unwrap()["message"]["payload"].clone();
            assert_eq!(listed["environments"][0]["name"], "api", "sorted by name");
            assert_eq!(listed["environments"][0].get("content_version"), None);
            let picked = ask("env/op/environment", json!({"environmentId":"env1"}))
                .await
                .unwrap()["message"]["payload"]
                .clone();
            let text = picked.to_string();
            assert!(
                !text.contains("SECRET-ENV") && !text.contains("debug-plain"),
                "{text}"
            );
            assert_eq!(picked["secrets"][0]["reference"], "op-env://env1/API_KEY");
            assert_eq!(picked["secrets"][1]["concealed"], false);
            assert!(
                ask("env/op/environment", json!({"environmentId":"--help"}))
                    .await
                    .is_err()
            );

            ask(
                "env/import",
                json!({"vars":[
                    {"name":"API_KEY","value":"op-env://env1/API_KEY","environment":"api"},
                    {"name":"APP_LOG_LEVEL","value":"op-env://env1/LOG_LEVEL","environment":"api"},
                    {"name":"GONE","value":"op-env://env1/GONE","environment":"api"}]}),
            )
            .await
            .unwrap();
            let shown = ask("env/list", json!({})).await.unwrap()["message"]["payload"].clone();
            assert_eq!(shown["vars"][0]["source"], "1password");
            assert_eq!(shown["vars"][0]["environment"], "api");
            // Renamed, it keeps the Environment it is shown by.
            ask(
                "env/set",
                json!({"name":"KEY","previous":"API_KEY","secret":true}),
            )
            .await
            .unwrap();
            let shown = ask("env/list", json!({})).await.unwrap()["message"]["payload"].clone();
            assert_eq!(shown["vars"][0]["environment"], "api");

            // Saved again as it is (the form sends its value back), too.
            ask(
                "env/set",
                json!({"name":"KEY","value":"op-env://env1/API_KEY","secret":true}),
            )
            .await
            .unwrap();
            let shown = ask("env/list", json!({})).await.unwrap()["message"]["payload"].clone();
            assert_eq!(shown["vars"][0]["environment"], "api");

            // Read for an agent: the Environment once, for all of its.
            let before = fs::read_to_string(&args)
                .unwrap()
                .matches("--reveal")
                .count();
            let (values, failed) =
                resolve_each(&program, &for_agents(home.path()).1, true, Some(7 * DAY)).await;
            assert_eq!(
                fs::read_to_string(&args)
                    .unwrap()
                    .matches("--reveal")
                    .count(),
                before + 1
            );
            assert!(values.contains(&("KEY".to_owned(), "SECRET-ENV-1".to_owned())));
            assert!(values.contains(&("APP_LOG_LEVEL".to_owned(), "debug-plain".to_owned())));
            assert_eq!(failed.len(), 1);
            assert!(
                failed[0].1.contains("not in this 1Password Environment"),
                "{failed:?}"
            );
            assert!(
                ask(
                    "env/set",
                    json!({"name":"X","value":"op-env://bad id/X","secret":true})
                )
                .await
                .is_err()
            );
        });
    }

    #[cfg(unix)]
    #[test]
    fn an_older_cli_is_said_not_to_know_environments() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("op");
        fs::write(
            &program,
            "#!/bin/sh\ncase \"$*\" in *--version*) echo 2.41.1 ;; *) echo '[ERROR] unknown command \"environment\" for \"op\"' >&2; exit 1 ;; esac\n",
        )
        .unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        run(async {
            let status = op_status(&program).await;
            assert_eq!(status["version"], "2.41.1");
            assert_eq!(status["environments"], false);
            assert_eq!(status["via"], "aries");
            let missing = op_status(&dir.path().join("none")).await;
            assert_eq!(missing["installed"], false);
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
