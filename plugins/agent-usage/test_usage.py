#!/usr/bin/env python3
"""usage.py 对着一个假的 Google、假的 agy 和假的 grok 跑：python3 test_usage.py

核对的是脚本读到的和打印的，不是 Google 和 Grok 本身。
"""

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import usage  # noqa: E402

SUMMARY = {"groups": [
    {"displayName": "Gemini models", "buckets": [
        {"bucketId": "g-weekly", "window": "weekly", "remainingFraction": 0.25, "resetTime": "2026-12-07T00:00:00Z"},
        {"bucketId": "g-5h", "window": "5h", "remainingFraction": 1}]},
    {"displayName": "Claude and GPT models", "buckets": [
        {"bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 0.9}]},
]}


class Google(BaseHTTPRequestHandler):
    asked = []
    status = 200

    def log_message(self, *_):
        pass

    def do_POST(self):
        Google.asked.append(self.headers.get("Authorization"))
        data = json.dumps(SUMMARY).encode("utf-8")
        self.send_response(Google.status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class Usage(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Google)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        Google.asked, Google.status = [], 200
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = self.tmp.name
        # An Antigravity provider's folder, signed in; a grok that says its plan.
        self.profile = os.path.join(root, "agy")
        os.makedirs(os.path.join(self.profile, "antigravity-acp"))
        self.sign_in(timedelta(hours=1))
        with open(os.path.join(self.profile, usage.AUTH_STATE), "w") as file:
            json.dump({"authMethod": "oauth-personal", "status": "authenticated"}, file)
        # An agy too old to say its usage, until a test gives a newer one.
        self.bin = os.path.join(root, "bin")
        os.makedirs(self.bin)
        self.agy("1.5.14")
        self.grok = os.path.join(root, "grok")
        self.say('{"type":"planUsage","planName":"SuperGrok","usage":{"period":"weekly","usedPercent":37.5,"resetsAtMs":1796601600000}}')
        self.service = os.path.join(root, "service")
        os.makedirs(self.service)
        self.configure({
            "antigravity": {"env": {"GEMINI_HOME": self.profile}},
            "grok": {"command": [self.grok]},
        })

    def sign_in(self, lasts):
        expiry = (datetime.now(timezone.utc) + lasts).isoformat()
        with open(os.path.join(self.profile, usage.TOKEN), "w") as file:
            json.dump({"token": {"access_token": "secret-token", "expiry": expiry}}, file)

    def script(self, path, body):
        with open(path, "w") as file:
            file.write("#!/bin/sh\n" + body)
        os.chmod(path, 0o755)

    def agy(self, version, usage_says="", code=0):
        """An agy of `version`: `usage --json` prints `usage_says`, and where it found its sign-in."""
        self.script(os.path.join(self.bin, "agy"), f"""
[ "$1" = "--version" ] && echo {version} && exit 0
[ "$1 $2" = "usage --json" ] || exit 9
cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" > "{self.tmp.name}/seen" || exit 8
echo "$GEMINI_HOME|$SSH_CONNECTION" > "{self.tmp.name}/seen-env"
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
                   ARIES_ANTIGRAVITY_QUOTA_URL=f"http://127.0.0.1:{self.server.server_port}/quota",
                   PATH=self.bin + ":/usr/bin:/bin", GEMINI_HOME="/elsewhere")
        return subprocess.run([sys.executable, os.path.join(HERE, "usage.py"), *args], capture_output=True, text=True, env=env)

    def providers(self):
        ran = self.run_it()
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(len(ran.stdout.strip().splitlines()), 1)
        return {entry["providerId"]: entry for entry in json.loads(ran.stdout)["providers"]}

    def test_both_are_read_as_the_service_s_own_entries_are(self):
        read = self.providers()
        self.assertEqual(Google.asked, ["Bearer secret-token"])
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

    def test_a_reading_is_kept_for_a_minute(self):
        self.providers()
        self.providers()
        self.assertEqual(len(Google.asked), 1)

    def test_what_is_off_or_not_signed_in_is_left_out(self):
        os.remove(os.path.join(self.profile, usage.TOKEN))
        self.say("", code=1, error="Error: Not signed in.")
        self.assertEqual(self.providers(), {})
        ran = self.run_it("status")
        self.assertNotEqual(ran.returncode, 0)
        self.sign_in(timedelta(hours=1))
        self.configure({"antigravity": {"enabled": False, "env": {"GEMINI_HOME": self.profile}}})
        self.assertEqual(self.providers(), {})
        self.assertEqual(Google.asked, [])

    def test_a_sign_in_that_ran_out_or_was_refused_says_so(self):
        # This agy does not renew it.
        self.sign_in(timedelta(minutes=-5))
        entry = self.providers()["antigravity"]
        self.assertIn("run out", entry["error"])
        self.assertEqual(Google.asked, [])
        self.sign_in(timedelta(hours=1))
        Google.status = 401
        self.assertIn("refused", self.providers()["antigravity"]["error"])

    def test_an_agy_that_says_its_usage_is_asked_instead_of_google(self):
        self.agy("1.5.22", json.dumps({"status": "SUCCESS", "num_turns": 0, "command": {"name": "usage", "data": {"groups": [
            {"name": "Gemini models", "buckets": [
                {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.4, "reset_time": "2026-12-07T00:00:00Z"},
                {"id": "gemini-5h", "window": "5h", "remaining_fraction": 1, "reset_time": "1970-01-01T00:00:00Z"}]}]}}}))
        # Its token has run out: that is the CLI's to renew, not a reason to stop.
        self.sign_in(timedelta(minutes=-5))
        entry = self.providers()["antigravity"]
        self.assertEqual(entry["displayName"], "Antigravity")
        self.assertEqual(entry["windows"], [
            {"id": "weekly", "label": "Weekly", "usedPct": 60.0, "resetsAt": "2026-12-07T00:00:00Z"},
            {"id": "5h", "label": "Session", "usedPct": 0.0, "resetsAt": None}])
        self.assertEqual(Google.asked, [])
        # It read a copy of the provider's sign-in, in a home of its own, on the token file.
        with open(os.path.join(self.tmp.name, "seen")) as file:
            self.assertEqual(json.load(file)["token"]["access_token"], "secret-token")
        with open(os.path.join(self.tmp.name, "seen-env")) as file:
            self.assertEqual(file.read().strip(), "|127.0.0.1 0 127.0.0.1 0")
        copy = os.path.join(self.tmp.name, "data/antigravity/antigravity/.gemini/antigravity-cli/antigravity-oauth-token")
        self.assertEqual(os.stat(copy).st_mode & 0o777, 0o600)

    def test_an_agy_that_fails_says_so_and_a_key_has_no_plan(self):
        self.agy("1.6.0", "", code=1)
        self.assertIn("could not be read", self.providers()["antigravity"]["error"])
        self.configure({"antigravity": {"authMethod": "gemini-api-key", "env": {"GEMINI_HOME": self.profile}}, "grok": {"enabled": False}})
        self.assertEqual(self.providers(), {})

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
        only = usage.antigravity_entries("antigravity", "Antigravity", {"groups": SUMMARY["groups"][:1]})
        self.assertEqual([(entry["providerId"], entry["displayName"]) for entry in only], [("antigravity", "Antigravity")])
        ran = self.run_it("status")
        self.assertEqual(ran.stdout.strip(), "Antigravity, Grok")


if __name__ == "__main__":
    unittest.main()
