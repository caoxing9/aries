#!/usr/bin/env python3
"""What is left of Antigravity's and Grok's plans, for Aries's usage.

`usage.py` prints one line of JSON, `{"providers":[…]}`: an entry for
each of the service's Antigravity and Grok providers that is signed in,
as the service's own entries for Claude and Codex are (`providerId`,
`displayName`, `windows` with `usedPct` and `resetsAt`).
`usage.py status` says in a line which were read, and fails when none.

Antigravity: its CLI says it from 1.5.22 on (`agy usage --json`, which
reads the sign-in under `$HOME/.gemini` only, so it is run with a home of
its own and a copy of the provider's token, as T3 Code does). An older
CLI has no command for it: the provider's own sign-in then asks Google
what the CLI asks, after the CLI renewed it (`agy acp`, `authenticate`).

Grok: `grok usage --json`; where that cannot say, its ACP server's
`_x.ai/billing`, as Lody reads it.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

QUOTA = "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary"
# Where the built-in Antigravity provider keeps its own, under the home folder.
ANTIGRAVITY_HOME = ".aries/providers/antigravity/default"
TOKEN = os.path.join("antigravity-acp", "antigravity-oauth-token")
# What would sign the CLI in otherwise than its folder says: left out, as
# the service leaves them out.
REMOVED = (
    "GEMINI_API_KEY GOOGLE_API_KEY GOOGLE_APPLICATION_CREDENTIALS GOOGLE_CLOUD_PROJECT"
    " GOOGLE_CLOUD_LOCATION GOOGLE_CLOUD_QUOTA_PROJECT GOOGLE_GENAI_USE_VERTEXAI GCLOUD_PROJECT"
    " CLOUDSDK_CORE_PROJECT AGY_ACP_CCPA_PROJECT AGY_ACP_ENABLE_OAUTH ANTIGRAVITY_HARNESS_PATH"
    " BROWSER ELECTRON_RUN_AS_NODE CHROME_CRASHPAD_PIPE_NAME GEMINI_HOME PYTHONUNBUFFERED"
).split()
# The first Antigravity CLI with `agy usage`.
USAGE_SINCE = (1, 5, 22)
AUTH_STATE = os.path.join("antigravity-acp", "aries-auth.json")
WEEKLY = "USAGE_PERIOD_TYPE_WEEKLY"
# How long a reading is good for: usage is asked for often.
FRESH = 60


def providers(config, family):
    """The service's providers of `family` that are on: `(name, settings)`."""
    listed = config.get("providers") if isinstance(config, dict) else None
    listed = listed if isinstance(listed, dict) else {}
    found = []
    for name, settings in [(family, listed.get(family) or {})] + sorted(listed.items()):
        settings = settings if isinstance(settings, dict) else {}
        own = name == family and not settings.get("extends")
        if (found and name == family) or not (own or settings.get("extends") == family):
            continue
        if settings.get("enabled") is not False:
            found.append((name, settings))
    return found


def variables(settings):
    env = settings.get("env")
    return {k: v for k, v in (env if isinstance(env, dict) else {}).items() if isinstance(v, str)}


def program(settings, name):
    """The CLI a provider runs: the one its settings name, else `name` on PATH."""
    command = settings.get("command")
    first = command[0] if isinstance(command, list) and command else None
    if isinstance(first, str) and os.path.isabs(first) and os.path.isfile(first):
        return first
    return shutil.which(name)


def iso(at):
    """A time as the entries give it, from milliseconds or what is one already."""
    if isinstance(at, (int, float)) and at > 0:
        return datetime.fromtimestamp(at / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    # An untouched limit says the Unix epoch: its window has not started.
    return at if isinstance(at, str) and at and not at.startswith("1970-") else None


def data(*inside):
    """A folder of this integration's own, for nobody else to read."""
    folder = os.path.join(os.environ.get("ARIES_PLUGIN_DATA") or tempfile.gettempdir(), *inside)
    os.makedirs(folder, mode=0o700, exist_ok=True)
    return folder


def acp(command, env, calls):
    """Asks a CLI's ACP server each of `calls` (`(method, params)`) in turn: the last answer's result."""
    try:
        cli = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               env=env, cwd=env.get("TMPDIR") or tempfile.gettempdir(), text=True)
    except OSError:
        return None
    timer = threading.Timer(25, cli.kill)
    timer.start()
    result = None
    try:
        for number, (method, params) in enumerate(calls, 1):
            cli.stdin.write(json.dumps({"jsonrpc": "2.0", "id": number, "method": method, "params": params}) + "\n")
            cli.stdin.flush()
            for line in cli.stdout:
                try:
                    said = json.loads(line)
                except ValueError:
                    continue
                if isinstance(said, dict) and said.get("id") == number and "method" not in said:
                    result = said.get("result")
                    break
            else:
                return None
            if result is None:
                return None
        return result
    except OSError:
        return None
    finally:
        timer.cancel()
        cli.kill()
        cli.wait()


INITIALIZE = ("initialize", {
    "protocolVersion": 1, "clientInfo": {"name": "aries", "title": "Aries", "version": "0"},
    "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False}})


# ---------------------------------------------------------------- Antigravity


def expired(token, now=None):
    """Whether a sign-in's token has run out (or is about to)."""
    try:
        at = datetime.fromisoformat(token["expiry"].replace("Z", "+00:00")).timestamp()
    except (KeyError, ValueError, AttributeError, TypeError):
        return True
    return at <= (time.time() if now is None else now) + 60


def signed_in(home):
    """The provider's sign-in with Google: its token, and how it signed in."""
    try:
        with open(os.path.join(home, TOKEN), encoding="utf-8") as file:
            token = json.load(file)["token"]
        if not token.get("access_token"):
            return None, None
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None, None
    try:
        with open(os.path.join(home, AUTH_STATE), encoding="utf-8") as file:
            method = json.load(file).get("authMethod")
    except (OSError, ValueError, AttributeError):
        method = None
    return token, method


def environment(settings, ssh, **own):
    """What the CLI is run with: the service's and the provider's, less what would sign it in otherwise."""
    env = {k: v for k, v in {**os.environ, **variables(settings)}.items() if k not in REMOVED}
    env.update(AGY_ACP_FORCE_FILE_STORAGE="1", AGY_CLI_DISABLE_AUTO_UPDATE="true", **own)
    if ssh:
        # Keeps the CLI on the token file instead of the keyring entry every profile shares.
        env["SSH_CONNECTION"] = os.environ.get("SSH_CONNECTION") or "127.0.0.1 0 127.0.0.1 0"
    return env


def version(agy):
    try:
        said = subprocess.run([agy, "--version"], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=10).stdout
        return tuple(int(part) for part in said.strip().split()[-1].split(".")[:3])
    except (OSError, ValueError, IndexError, subprocess.TimeoutExpired):
        return None


def said_by_cli(agy, name, home, settings):
    """`agy usage --json`, with a home of its own and a copy of the provider's token: `(summary, error)`."""
    private = data("antigravity", name.replace(os.sep, "_"))
    kept = os.path.join(private, ".gemini", "antigravity-cli")
    os.makedirs(kept, mode=0o700, exist_ok=True)
    # Copied each time, so that the reading follows the provider's sign-in as it is now.
    copy = os.path.join(kept, "antigravity-oauth-token")
    with open(os.open(copy, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as to, open(os.path.join(home, TOKEN), "rb") as file:
        to.write(file.read())
    try:
        ran = subprocess.run([agy, "usage", "--json"], stdin=subprocess.DEVNULL, capture_output=True, text=True,
                             timeout=30, cwd=private, env=environment(settings, True, HOME=private, USERPROFILE=private))
    except (OSError, subprocess.TimeoutExpired):
        return None, "Antigravity's limits could not be read"
    if ran.returncode != 0:
        if "please sign in" in ran.stderr.lower():
            return None, "Antigravity's sign-in was refused: sign in again"
        return None, "Antigravity's limits could not be read"
    try:
        said = json.loads(ran.stdout)
        if said["status"] != "SUCCESS" or said["command"]["name"] != "usage":
            raise ValueError
        return said["command"]["data"], None
    except (ValueError, KeyError, TypeError):
        return None, "Antigravity's limits could not be read"


def said_by_google(agy, home, settings, method):
    """For a CLI too old to say: the provider's sign-in asks Google itself. `(summary, error)`."""
    token, _ = signed_in(home)
    if token and expired(token) and agy:
        # The CLI renews its own sign-in when it is asked to authenticate.
        with tempfile.TemporaryDirectory() as run:
            acp([agy, "acp", "--gemini-dir", home, "--app-data-dir", "antigravity-acp"],
                environment(settings, method == "oauth-personal", GEMINI_HOME=home, TMPDIR=run),
                [INITIALIZE, ("authenticate", {"methodId": method})])
        token, _ = signed_in(home)
    if not token or expired(token):
        return None, "Antigravity's sign-in has run out: send it a message once to renew it"
    request = urllib.request.Request(
        os.environ.get("ARIES_ANTIGRAVITY_QUOTA_URL", QUOTA), data=b"{}",
        headers={"Authorization": "Bearer " + token["access_token"], "Content-Type": "application/json", "User-Agent": "antigravity"},
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as answer:
            return json.load(answer), None
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            return None, "Antigravity's sign-in was refused: sign in again"
        return None, f"Google answered {error.code} for Antigravity's usage"
    except (OSError, ValueError):
        return None, "Google could not be reached for Antigravity's usage"


def antigravity_windows(group):
    """A group's limits as windows: `5h` and `weekly`. The CLI's words for each, or Google's."""
    windows = []
    for bucket in group.get("buckets") or []:
        left = bucket.get("remaining_fraction", bucket.get("remainingFraction"))
        if not isinstance(left, (int, float)) or isinstance(left, bool):
            continue
        kind = bucket.get("window") or bucket.get("id") or bucket.get("bucketId") or ""
        label = {"5h": "Session", "weekly": "Weekly"}.get(kind) or bucket.get("name") or bucket.get("displayName") or kind
        if not label:
            continue
        windows.append({
            "id": kind or label,
            "label": label,
            "usedPct": round(100 - max(0.0, min(1.0, left)) * 100, 1),
            "resetsAt": iso(bucket.get("reset_time", bucket.get("resetTime"))),
        })
    return windows


def antigravity_entries(name, label, summary):
    """What was said as entries: one for each group of models, which share limits (Gemini's, Claude and GPT's)."""
    groups = [g for g in summary.get("groups") or [] if isinstance(g, dict)]
    groups = [(g, antigravity_windows(g)) for g in groups]
    groups = [(g, windows) for g, windows in groups if windows]
    entries = []
    for at, (group, windows) in enumerate(groups):
        models = group.get("name") or group.get("displayName") or f"Group {at + 1}"
        entries.append({
            # The first is the provider's own, which the composer's warning looks for.
            "providerId": name if at == 0 else f"{name}/{at + 1}",
            "displayName": label if len(groups) == 1 else f"{label} · {models}",
            "windows": windows,
        })
    return entries or [{"providerId": name, "displayName": label, "windows": []}]


def antigravity(name, settings):
    label = settings.get("label") or "Antigravity"
    home = variables(settings).get("GEMINI_HOME") or os.path.join(os.path.expanduser("~"), ANTIGRAVITY_HOME)
    token, kept = signed_in(home)
    method = settings.get("authMethod") or kept or "oauth-personal"
    # A key or the Agent Platform has no plan of the account's to read.
    if not token or method not in ("oauth-personal", "oauth-business"):
        return []
    agy = program(settings, "agy")
    if agy and (version(agy) or (0,)) >= USAGE_SINCE:
        summary, error = said_by_cli(agy, name, home, settings)
    else:
        summary, error = said_by_google(agy, home, settings, method)
    if summary is None:
        return [{"providerId": name, "displayName": label, "windows": [], "error": error}]
    return antigravity_entries(name, label, summary)


# ----------------------------------------------------------------------- Grok


def grok_windows(said):
    """The plan's limits in what `grok usage --json` prints, wherever they are in it."""
    windows = []

    def look(value):
        if isinstance(value, list):
            for each in value:
                look(each)
        elif isinstance(value, dict):
            used = value.get("usedPercent", value.get("used_percent"))
            if isinstance(used, (int, float)) and not isinstance(used, bool):
                period = value.get("period") if isinstance(value.get("period"), str) else "plan"
                if not any(window["id"] == period for window in windows):
                    resets = next((value[k] for k in ("resetsAtMs", "resetsAt", "resets_at", "resetAt") if value.get(k)), None)
                    windows.append({
                        "id": period,
                        "label": {"weekly": "Weekly", "monthly": "Monthly"}.get(period, period.capitalize()),
                        "usedPct": round(max(0.0, min(100.0, used)), 1),
                        "resetsAt": iso(resets),
                    })
            for each in value.values():
                look(each)

    look(said)
    return windows


def amount(value):
    """A number as Grok's billing gives one: itself, in text, or in `val`."""
    if isinstance(value, dict):
        value = value.get("val")
    try:
        value = float(value) if not isinstance(value, bool) else None
    except (TypeError, ValueError):
        return None
    return value if value is not None and value >= 0 else None


def grok_billing(billing):
    """`_x.ai/billing`'s answer as `(plan, windows)`, read as Lody reads it."""
    if isinstance(billing, dict) and "result" in billing:
        billing = billing["result"]
    config = billing.get("config") if isinstance(billing, dict) else None
    if not isinstance(config, dict):
        return None, []
    history = config.get("history")
    current = config.get("currentPeriod")
    period = current or (history[-1] if isinstance(history, list) and history else None) or config
    if not isinstance(period, dict):
        return None, []
    over = config if period is current else {}
    used = amount(period.get("creditUsagePercent"))
    if used is None:
        used = amount(over.get("creditUsagePercent"))
    if used is None:
        limit = amount(period.get("monthlyLimit", over.get("monthlyLimit")))
        spent = next((n for n in (amount(place.get(key)) for place, key in (
            (period, "totalUsed"), (period, "includedUsed"), (period, "used"), (over, "totalUsed"), (over, "used"))) if n is not None), None)
        if limit and spent is not None:
            used = spent / limit * 100
    weekly = period.get("type") == WEEKLY
    if used is None and config.get("isUnifiedBillingUser") is True and isinstance(current, dict) and current.get("type") == WEEKLY \
            and all(amount(config.get(key)) == 0 for key in ("onDemandCap", "onDemandUsed", "prepaidBalance")):
        # A weekly plan with nothing bought on top and nothing said: none of it is used.
        used = 0
    plan = billing.get("subscriptionTier") or billing.get("subscription_tier")
    plan = plan if isinstance(plan, str) and plan.strip() else None
    if used is None:
        return plan, []
    ends = period.get("end") or period.get("billingPeriodEnd") or config.get("billingPeriodEnd")
    return plan, [{
        "id": "weekly" if weekly else "period",
        "label": "Weekly" if weekly else "Billing period",
        "usedPct": round(min(100.0, used), 1),
        "resetsAt": iso(ends),
    }]


def grok(name, settings):
    cli = program(settings, "grok")
    if not cli:
        return []
    env = {**os.environ, **variables(settings)}
    said, why = None, ""
    try:
        ran = subprocess.run([cli, "usage", "--json"], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=25, env=env)
        why = ran.stderr.lower()
        said = json.loads(ran.stdout) if ran.returncode == 0 else None
    except (OSError, ValueError, subprocess.TimeoutExpired):
        pass
    windows = grok_windows(said) if said is not None else []
    plan = next((said[k] for k in ("planName", "plan") if isinstance(said, dict) and isinstance(said.get(k), str)), None)
    # Not signed in, or managed by a team: nothing to show. A Grok that
    # cannot say it this way is asked the other.
    if not windows and "not signed in" not in why and "managed by your team" not in why:
        plan, windows = grok_billing(acp([cli, "acp"], env, [INITIALIZE, ("_x.ai/billing", {})]))
    if not windows:
        return []
    return [{"providerId": name, "displayName": settings.get("label") or "Grok", "planLabel": plan, "windows": windows}]


# ----------------------------------------------------------------------- All


def read():
    home = os.environ.get("ARIES_SERVICE_HOME") or os.path.join(os.path.expanduser("~"), ".aries", "service")
    try:
        with open(os.path.join(home, "config.json"), encoding="utf-8") as file:
            config = json.load(file)
    except (OSError, ValueError):
        config = {}
    entries = []
    for family, reader in (("antigravity", antigravity), ("grok", grok)):
        for name, settings in providers(config, family):
            try:
                entries.extend(reader(name, settings))
            except Exception:  # one that cannot be read does not hide the others
                pass
    return entries


def recent():
    """The last reading, while it is fresh; and where it is kept."""
    kept = os.path.join(data(), "usage.json")
    try:
        if time.time() - os.path.getmtime(kept) < FRESH:
            with open(kept, encoding="utf-8") as file:
                return json.load(file), kept
    except (OSError, ValueError):
        pass
    return None, kept


def main():
    entries, kept = recent()
    if entries is None or sys.argv[1:] == ["status"]:
        entries = read()
        # Kept only when all were read: an error is asked about again.
        if entries and not any(entry.get("error") for entry in entries):
            try:
                with open(kept, "w", encoding="utf-8") as file:
                    json.dump(entries, file)
            except OSError:
                pass
    if sys.argv[1:] == ["status"]:
        names = sorted({entry["displayName"].split(" · ")[0] for entry in entries if entry.get("windows")})
        if not names:
            sys.exit("No Antigravity or Grok plan could be read on this computer")
        print(", ".join(names))
        return
    print(json.dumps({"providers": entries}, ensure_ascii=False))


if __name__ == "__main__":
    main()
