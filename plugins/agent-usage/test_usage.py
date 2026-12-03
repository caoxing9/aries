#!/usr/bin/env python3
"""usage.py 对着假的 agy 和假的 grok 跑：python3 test_usage.py

核对的是脚本读到的和打印的，不是 Antigravity 和 Grok 本身。
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import usage  # noqa: E402

def said(*groups):
    """What `agy usage --json` prints of `groups`."""
    return json.dumps({"status": "SUCCESS", "num_turns": 0, "command": {"name": "usage", "data": {"groups": list(groups)}}})


GEMINI = {"name": "Gemini models", "buckets": [
    {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.25, "reset_time": "2026-12-07T00:00:00Z"},
    # An untouched limit: its window has not started.
    {"id": "gemini-5h", "window": "5h", "remaining_fraction": 1, "reset_time": "1970-01-01T00:00:00Z"}]}
OTHERS = {"name": "Claude and GPT models", "buckets": [
    {"id": "3p-weekly", "window": "weekly", "remaining_fraction": 0.9}]}


class Usage(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = self.tmp.name
        # An Antigravity provider's folder, signed in; a grok that says its plan.
        self.profile = os.path.join(root, "agy")
        os.makedirs(os.path.join(self.profile, "antigravity-acp"))
        self.sign_in()
        with open(os.path.join(self.profile, usage.AUTH_STATE), "w") as file:
            json.dump({"authMethod": "oauth-personal", "status": "authenticated"}, file)
        self.bin = os.path.join(root, "bin")
        os.makedirs(self.bin)
        self.agy("1.5.22", said(GEMINI, OTHERS))
        self.grok = os.path.join(root, "grok")
        self.say('{"type":"planUsage","planName":"SuperGrok","usage":{"period":"weekly","usedPercent":37.5,"resetsAtMs":1796601600000}}')
        self.service = os.path.join(root, "service")
        os.makedirs(self.service)
        self.configure({
            "antigravity": {"env": {"GEMINI_HOME": self.profile}},
            "grok": {"command": [self.grok]},
        })

    def sign_in(self):
        with open(os.path.join(self.profile, usage.TOKEN), "w") as file:
            json.dump({"token": {"access_token": "secret-token"}}, file)

    def script(self, path, body):
        with open(path, "w") as file:
            file.write("#!/bin/sh\n" + body)
        os.chmod(path, 0o755)

    def agy(self, version, usage_says="", code=0, error=""):
        """An agy of `version`: `usage --json` prints `usage_says`, and where it found its sign-in."""
        self.script(os.path.join(self.bin, "agy"), f"""
[ "$1" = "--version" ] && echo {version} && exit 0
[ "$1 $2" = "usage --json" ] || exit 9
cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" > "{self.tmp.name}/seen" || exit 8
echo "$GEMINI_HOME|$SSH_CONNECTION" > "{self.tmp.name}/seen-env"
echo '{error}' >&2
cat <<'END'
{usage_says}
END
exit {code}
""")

    def say(self, words, code=0, billing=None, error="Error: nothing"):
        """A grok: `usage --json` prints `words`; its ACP server answers `_x.ai/billing` with `billing`."""
        answer = json.dumps({"jsonrpc": "2.0", "id": 2, "result": billing} if billing else
                            {"jsonrpc": "2.0", "id": 2, "error": {"code": -32601, "message": "no"}})
        self.script(self.grok, f"""
if [ "$1" = "acp" ]; then
  read first; echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1}}}}'
  read second; echo "$second" > "{self.tmp.name}/asked"; echo '{answer}'
  exit 0
fi
[ "$1 $2" = "usage --json" ] || exit 9
[ {code} = 0 ] || echo "{error}" >&2
cat <<'END'
{words}
END
exit {code}
""")

    def configure(self, providers):
        with open(os.path.join(self.service, "config.json"), "w") as file:
            json.dump({"providers": providers}, file)

    def run_it(self, *args):
        env = dict(os.environ, ARIES_SERVICE_HOME=self.service, ARIES_PLUGIN_DATA=os.path.join(self.tmp.name, "data"),
                   PATH=self.bin + ":/usr/bin:/bin", GEMINI_HOME="/elsewhere")
        return subprocess.run([sys.executable, os.path.join(HERE, "usage.py"), *args], capture_output=True, text=True, env=env)

    def providers(self):
        ran = self.run_it()
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(len(ran.stdout.strip().splitlines()), 1)
        return {entry["providerId"]: entry for entry in json.loads(ran.stdout)["providers"]}

    def test_both_are_read_as_the_service_s_own_entries_are(self):
        read = self.providers()
        # Each group of models has its own limits: the first is the provider's own.
        first, second = read["antigravity"], read["antigravity/2"]
        self.assertEqual(first["displayName"], "Antigravity · Gemini models")
        self.assertEqual(first["windows"], [
            {"id": "weekly", "label": "Weekly", "usedPct": 75.0, "resetsAt": "2026-12-07T00:00:00Z"},
            {"id": "5h", "label": "Session", "usedPct": 0.0, "resetsAt": None}])
        self.assertEqual(second["windows"][0]["usedPct"], 10.0)
        self.assertEqual(read["grok"]["planLabel"], "SuperGrok")
        self.assertEqual(read["grok"]["windows"], [
            {"id": "weekly", "label": "Weekly", "usedPct": 37.5, "resetsAt": "2026-12-07T00:00:00Z"}])
        self.assertNotIn("secret-token", json.dumps(read))
        # agy read a copy of the provider's sign-in, in a home of its own, on the token file.
        with open(os.path.join(self.tmp.name, "seen")) as file:
            self.assertEqual(json.load(file)["token"]["access_token"], "secret-token")
        with open(os.path.join(self.tmp.name, "seen-env")) as file:
            self.assertEqual(file.read().strip(), "|127.0.0.1 0 127.0.0.1 0")
        self.assertEqual(os.stat(self.copy()).st_mode & 0o777, 0o600)

    def copy(self):
        return os.path.join(self.tmp.name, "data/antigravity/antigravity/.gemini/antigravity-cli/antigravity-oauth-token")

    def test_a_reading_is_kept_for_a_minute(self):
        self.providers()
        os.remove(os.path.join(self.tmp.name, "seen"))
        self.providers()
        self.assertFalse(os.path.exists(os.path.join(self.tmp.name, "seen")))

    def test_what_is_off_or_not_signed_in_is_left_out(self):
        self.providers()
        os.remove(os.path.join(self.tmp.name, "data/usage.json"))
        os.remove(os.path.join(self.profile, usage.TOKEN))
        self.say("", code=1, error="Error: Not signed in.")
        self.assertEqual(self.providers(), {})
        # Signed out: the copy of its token went with it.
        self.assertFalse(os.path.exists(self.copy()))
        self.assertNotEqual(self.run_it("status").returncode, 0)
        self.sign_in()
        self.configure({"antigravity": {"enabled": False, "env": {"GEMINI_HOME": self.profile}}, "grok": {"enabled": False}})
        self.assertEqual(self.providers(), {})
        # A key has no plan of the account's to read.
        self.configure({"antigravity": {"authMethod": "gemini-api-key", "env": {"GEMINI_HOME": self.profile}}, "grok": {"enabled": False}})
        self.assertEqual(self.providers(), {})
        self.assertFalse(os.path.exists(os.path.join(self.tmp.name, "seen")) and os.path.exists(self.copy()))

    def test_an_agy_too_old_to_say_is_not_asked_and_says_to_update(self):
        self.agy("1.5.21", said(GEMINI))
        self.assertEqual(self.providers()["antigravity"]["error"], usage.UPDATE)
        self.assertFalse(os.path.exists(os.path.join(self.tmp.name, "seen")))
        self.assertFalse(os.path.exists(self.copy()))
        # One that does not say its version says so by not knowing the command.
        self.agy("unknown", code=2, error='error: unexpected argument "usage"')
        self.assertEqual(self.providers()["antigravity"]["error"], usage.UPDATE)

    def test_an_agy_that_fails_says_why(self):
        self.agy("1.6.0", code=1, error="Please sign in first")
        self.assertIn("Sign in", self.providers()["antigravity"]["error"])
        self.agy("1.6.0", code=1)
        self.assertIn("could not be read", self.providers()["antigravity"]["error"])
        self.agy("1.6.0", '{"status":"ERROR"}')
        self.assertIn("could not be read", self.providers()["antigravity"]["error"])

    def test_a_grok_that_cannot_say_its_usage_is_asked_for_its_billing(self):
        billing = {"result": {"subscriptionTier": "SuperGrok Heavy", "config": {"isUnifiedBillingUser": True, "currentPeriod": {
            "type": "USAGE_PERIOD_TYPE_WEEKLY", "creditUsagePercent": 12.5, "end": "2026-12-08T00:00:00Z"}}}}
        self.say("", code=1, billing=billing, error="Error: Grok's background service can't report usage yet.")
        entry = self.providers()["grok"]
        self.assertEqual(entry["planLabel"], "SuperGrok Heavy")
        self.assertEqual(entry["windows"], [
            {"id": "weekly", "label": "Weekly", "usedPct": 12.5, "resetsAt": "2026-12-08T00:00:00Z"}])
        with open(os.path.join(self.tmp.name, "asked")) as file:
            self.assertEqual(json.loads(file.read())["method"], "_x.ai/billing")
        # Used of a limit, where no percentage is said; and nothing where neither is.
        spent = {"config": {"billingPeriodEnd": "2027-01-01T00:00:00Z", "monthlyLimit": {"val": "200"}, "totalUsed": {"val": 50}}}
        self.assertEqual(usage.grok_billing(spent), (None, [
            {"id": "period", "label": "Billing period", "usedPct": 25.0, "resetsAt": "2027-01-01T00:00:00Z"}]))
        self.assertEqual(usage.grok_billing({"config": {}}), (None, []))
        self.assertEqual(usage.grok_billing(None), (None, []))

    def test_each_account_of_a_family_is_read(self):
        config = {"providers": {"work": {"extends": "antigravity", "label": "Work"}, "codex": {}, "grok": {"enabled": False}}}
        self.assertEqual([name for name, _ in usage.providers(config, "antigravity")], ["antigravity", "work"])
        self.assertEqual(usage.providers(config, "grok"), [])
        self.assertEqual([name for name, _ in usage.providers({}, "grok")], ["grok"])

    def test_one_group_goes_by_the_provider_s_name_and_status_names_what_was_read(self):
        only = usage.antigravity_entries("antigravity", "Antigravity", {"groups": [GEMINI]})
        self.assertEqual([(entry["providerId"], entry["displayName"]) for entry in only], [("antigravity", "Antigravity")])
        self.assertEqual(self.run_it("status").stdout.strip(), "Antigravity, Grok")


if __name__ == "__main__":
    unittest.main()
