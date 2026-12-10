#!/usr/bin/env python3
"""Property-based tests for plugins/feishu (S19: exhaustive scope-subset & profile migration)."""

import itertools
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import feishu  # noqa: E402
from test_feishu import FAKE, executable  # noqa: E402


class TestFeishuPBT(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp(prefix="aries-pbt-feishu-")
        self.bin = os.path.join(self.work, "bin")
        os.makedirs(self.bin)
        executable(os.path.join(self.bin, "lark-cli"), FAKE)
        self.log = os.path.join(self.work, "log")
        self.opened = os.path.join(self.work, "opened")
        self.state = os.path.join(self.work, "state.json")
        executable(
            os.path.join(self.work, "open"),
            '#!/bin/sh\nprintf "%%s\\n" "$1" >>"%s"\n' % self.opened,
        )
        self.env = dict(
            os.environ,
            ARIES_FEISHU_PATH=self.bin,
            ARIES_PLUGIN_DATA=os.path.join(self.work, "data"),
            FAKE_LOG=self.log,
            FAKE_STATE=self.state,
            FEISHU_OPEN=os.path.join(self.work, "open"),
            PATH="/usr/bin:/bin",
        )
        self.env.pop("FEISHU_LARK_CLI", None)

    def tearDown(self):
        shutil.rmtree(self.work, ignore_errors=True)

    def run_feishu(self, *args, extra_env=None):
        env = dict(self.env)
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            [sys.executable, os.path.join(HERE, "feishu.py"), *args],
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
        )

    def test_s19_exhaustive_scope_subsets_login_and_status(self):
        """Exhaustively test all 2^len(SCOPES) = 8 subsets of granted scopes."""
        required = list(feishu.SCOPES)
        for r in range(len(required) + 1):
            for subset in itertools.combinations(required, r):
                # Reset logs and state
                for p in (self.log, self.opened):
                    if os.path.exists(p):
                        os.remove(p)
                with open(self.state, "w") as f:
                    json.dump(
                        {
                            "configured": True,
                            "user": {
                                "open_id": "ou_test",
                                "name": "Tester",
                                "scope": " ".join(subset),
                            },
                        },
                        f,
                    )

                # Empty scope list means older lark-cli that omits scopes -> treated as non-missing
                missing_expected = [s for s in required if s not in subset] if subset else []
                # 1. `missing()` pure invariant
                user = {"name": "Tester", "open_id": "ou_test", "scopes": list(subset)}
                self.assertEqual(feishu.missing(user), missing_expected)

                # 2. `login` must skip browser OAuth iff `missing()` is empty,
                #    and must request ALL required scopes via `auth login` whenever any scope is missing.
                res = self.run_feishu("login")
                self.assertEqual(res.returncode, 0, f"subset={subset}: {res.stderr}")
                with open(self.log) as f:
                    calls = [json.loads(line) for line in f]
                login_calls = [c for c in calls if c["args"][:2] == ["auth", "login"]]
                if not missing_expected:
                    self.assertEqual(len(login_calls), 0, f"complete/legacy subset {subset} should not re-login")
                    self.assertFalse(os.path.exists(self.opened))
                else:
                    self.assertEqual(len(login_calls), 1, f"incomplete subset {subset} must re-login")
                    self.assertTrue(os.path.exists(self.opened))
                    # After login completes, state has all required scopes
                    with open(self.state) as f:
                        final_state = json.load(f)
                    self.assertEqual(final_state["user"]["scope"].split(), required)

    def test_s19_legacy_app_secret_passed_only_via_stdin_never_argv(self):
        """When migrating an earlier params.json app_id/app_secret, secret must go through stdin, never argv."""
        secret_sentinel = "super_secret_value_999"
        data_dir = self.env["ARIES_PLUGIN_DATA"]
        os.makedirs(data_dir, exist_ok=True)
        with open(os.path.join(data_dir, "params.json"), "w") as f:
            json.dump({"app_id": "cli_legacy_123", "app_secret": secret_sentinel}, f)
        res = self.run_feishu("login")
        self.assertEqual(res.returncode, 0, res.stderr)
        with open(self.log) as f:
            calls = [json.loads(line) for line in f]
        profile_adds = [c for c in calls if c["args"][:2] == ["profile", "add"]]
        self.assertEqual(len(profile_adds), 1)
        # Never leaks secret into CLI args
        for c in calls:
            self.assertNotIn(secret_sentinel, " ".join(c["args"]))
        self.assertEqual(profile_adds[0]["stdin"], secret_sentinel)
        # Subsequent calls are bound to profile `aries`
        status_calls = [c for c in calls if c["args"][:2] == ["auth", "status"]]
        self.assertTrue(any(c["profile"] == feishu.PROFILE for c in status_calls))


if __name__ == "__main__":
    unittest.main()
