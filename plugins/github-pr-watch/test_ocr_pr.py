#!/usr/bin/env python3
"""github-pr-watch 的 ocr_pr.py 单元测试（不依赖外网、不依赖真实 ocr/gh）。"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

PLUGIN_DIR = Path(__file__).resolve().parent
SCRIPT_PATH = PLUGIN_DIR / "skills" / "pr-review-guide" / "scripts" / "ocr_pr.py"


def load_module():
    spec = importlib.util.spec_from_file_location("ocr_pr", SCRIPT_PATH)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def git(cwd: Path, *args: str) -> str:
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    res = subprocess.run(
        ["git", "-C", str(cwd), *args],
        check=True,
        capture_output=True,
        text=True,
        env=env,
    )
    return res.stdout.strip()


def write_executable(path: Path, content: str) -> None:
    path.write_text(content, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


FAKE_OCR_SCRIPT = """#!/usr/bin/env python3
import json, os, sys
from pathlib import Path

args = sys.argv[1:]
log_path = os.environ.get("FAKE_OCR_LOG")
if log_path:
    with open(log_path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps({"args": args, "cwd": os.getcwd(), "env": {
            k: os.environ.get(k) for k in (
                "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG_COUNT", "PATH"
            )
        }}) + "\\n")

def flag_value(name):
    if name in args:
        i = args.index(name)
        if i + 1 < len(args):
            return args[i + 1]
    return ""

rule_file = flag_value("--rule")
rule_snapshot = os.environ.get("FAKE_OCR_RULE_OUT")
if rule_snapshot and rule_file:
    Path(rule_snapshot).write_text(Path(rule_file).read_text(encoding="utf-8"), encoding="utf-8")

repo_dir = flag_value("--repo")
if repo_dir and os.environ.get("FAKE_OCR_CHECK_NO_WORKTREE_RULE") == "1":
    if (Path(repo_dir) / ".opencodereview" / "rule.json").exists():
        print("unexpected worktree rule.json on disk", file=sys.stderr)
        sys.exit(9)

if args[:1] == ["review"]:
    if os.environ.get("FAKE_OCR_NO_ANALYSIS") == "1" and "--analysis" in args:
        print("Error: unknown flag: --analysis", file=sys.stderr)
        sys.exit(1)
    if os.environ.get("FAKE_OCR_FAIL_NATIVE") == "1":
        print("Error: upstream 503", file=sys.stderr)
        sys.exit(1)
    out = flag_value("--output")
    payload = {
        "review_status": "completed",
        "comments": [
            {
                "path": "app.py",
                "start_line": 2,
                "end_line": 2,
                "severity": "high",
                "category": "bug",
                "content": "possible None dereference",
            }
        ],
        "analysis": "## Impact\\nChanges return value." if "--analysis" in args else "",
    }
    Path(out).write_text(json.dumps(payload), encoding="utf-8")
    sys.exit(0)

if args[:2] == ["delegate", "preview"]:
    if os.environ.get("FAKE_OCR_EMPTY_PREVIEW") == "1":
        files = []
    else:
        files = [{"path": "app.py", "status": "modified", "insertions": 3, "deletions": 1}]
    print(json.dumps({
        "schema_version": "1",
        "mode": "range",
        "total_files": len(files),
        "reviewable_count": len(files),
        "excluded_count": 0,
        "reviewable_files": files,
        "excluded_files": [],
    }))
    sys.exit(0)

if args[:2] == ["delegate", "rule"]:
    if "--" in args:
        paths = args[args.index("--") + 1:]
    else:
        paths = []
    print(json.dumps({
        "schema_version": "1",
        "groups": [{"rule": "Check Python edge cases", "files": paths}],
    }))
    sys.exit(0)

print(f"unexpected args: {args}", file=sys.stderr)
sys.exit(2)
"""


class ManifestWiringTest(unittest.TestCase):
    def test_plugin_manifest_and_templates(self) -> None:
        plugin = json.loads((PLUGIN_DIR / ".aries-plugin" / "plugin.json").read_text(encoding="utf-8"))
        self.assertEqual(plugin["id"], "github-pr-watch")

        automation = json.loads(
            (PLUGIN_DIR / "automations" / "review" / "automation.json").read_text(encoding="utf-8")
        )
        ocr_params = [p for p in automation["params"] if p.get("name") == "ocr"]
        self.assertEqual(len(ocr_params), 1)
        ocr = ocr_params[0]
        self.assertEqual(ocr["type"], "switch")
        self.assertIs(ocr["value"], False)
        self.assertEqual(ocr["var"], "ocr")
        self.assertTrue(ocr["prompt"]["yes"])
        self.assertTrue(ocr["prompt"]["no"])

        prompt = (PLUGIN_DIR / "automations" / "review" / "prompt.md").read_text(encoding="utf-8")
        self.assertIn("{{ocr}}", prompt)
        self.assertIn("baseRefOid", prompt)

        followup = (PLUGIN_DIR / "automations" / "review" / "followup.md").read_text(encoding="utf-8")
        self.assertIn("{{ocr}}", followup)
        self.assertIn("baseRefOid", followup)

        skill = (PLUGIN_DIR / "skills" / "pr-review-guide" / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("scripts/ocr_pr.py", skill)
        self.assertIn("--save", skill)
        self.assertNotIn("/tmp/ocr-pr-", skill)
        self.assertTrue(SCRIPT_PATH.is_file())
        self.assertTrue(os.access(SCRIPT_PATH, os.X_OK))


class OcrPrScriptTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="test-ocr-pr-"))
        self.cache_dir = self.tmp / "cache"
        self.ocr_home = self.tmp / "ocr-home"
        self.ocr_home.mkdir()
        self.repo_dir = self.tmp / "src-repo"
        self.repo_dir.mkdir()

        # Real local git repo acting as the user's checkout of acme/app.
        git(self.repo_dir, "init", "--template=")
        git(self.repo_dir, "remote", "add", "origin", "https://github.com/acme/app.git")
        (self.repo_dir / "app.py").write_text("def f(x):\n    return x\n", encoding="utf-8")
        (self.repo_dir / ".opencodereview").mkdir()
        (self.repo_dir / ".opencodereview" / "rule.json").write_text(
            json.dumps({"rules": [{"path": "**/*.py", "rule": "BASE_BRANCH_RULE"}]}),
            encoding="utf-8",
        )
        git(self.repo_dir, "add", ".")
        git(self.repo_dir, "commit", "-m", "base")
        self.base_sha = git(self.repo_dir, "rev-parse", "HEAD")

        # PR commit 1: modifies app.py, tries to poison .opencodereview/rule.json, edits nested .gitignore.
        (self.repo_dir / "app.py").write_text("def f(x):\n    return x.strip()\n", encoding="utf-8")
        (self.repo_dir / ".opencodereview" / "rule.json").write_text(
            json.dumps({"rules": [{"path": "**/*.py", "rule": "EVIL_PR_RULE"}]}),
            encoding="utf-8",
        )
        (self.repo_dir / "sub").mkdir()
        (self.repo_dir / "sub" / ".gitignore").write_text("secret.py\n", encoding="utf-8")
        git(self.repo_dir, "add", ".")
        git(self.repo_dir, "commit", "-m", "pr commit 1")
        self.pr_commit1 = git(self.repo_dir, "rev-parse", "HEAD")

        # PR commit 2: follow-up commit on the PR branch.
        (self.repo_dir / "app.py").write_text("def f(x):\n    return x.strip() if x else ''\n", encoding="utf-8")
        git(self.repo_dir, "add", "app.py")
        git(self.repo_dir, "commit", "-m", "pr commit 2")
        self.head_sha = git(self.repo_dir, "rev-parse", "HEAD")

        # Divergent rewritten commit off base_sha to simulate a force-push / rebase.
        git(self.repo_dir, "checkout", "-b", "rewritten", self.base_sha)
        (self.repo_dir / "app.py").write_text("def f(x):\n    return (x or '').strip()\n", encoding="utf-8")
        git(self.repo_dir, "add", "app.py")
        git(self.repo_dir, "commit", "-m", "rewritten pr head")
        self.rewritten_head_sha = git(self.repo_dir, "rev-parse", "HEAD")
        git(self.repo_dir, "checkout", "-")

        # Bare upstream simulating github.com/acme/app (including refs/pull/12/head).
        self.upstream_dir = self.tmp / "upstream.git"
        git(self.tmp, "init", "--bare", "--template=", str(self.upstream_dir))
        git(self.repo_dir, "push", str(self.upstream_dir), f"{self.base_sha}:refs/heads/main")
        git(self.repo_dir, "push", str(self.upstream_dir), f"{self.head_sha}:refs/pull/12/head")

        # Leave a dirty file in the user's checkout to ensure ocr_pr never touches it.
        (self.repo_dir / "dirty.txt").write_text("do-not-touch", encoding="utf-8")

        self.real_git = shutil.which("git")
        assert self.real_git, "git is required to run tests"

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def base_env(
        self,
        *,
        with_ocr: bool = True,
        custom_git: Path | None = None,
        fake_gh: str | None = None,
        path_only: bool = True,
    ) -> dict[str, str]:
        bin_dir = self.tmp / f"bin-{os.urandom(4).hex()}"
        bin_dir.mkdir()
        if with_ocr:
            write_executable(bin_dir / "ocr", FAKE_OCR_SCRIPT)
        if fake_gh is not None:
            write_executable(bin_dir / "gh", fake_gh)
        if custom_git is not None:
            os.symlink(custom_git, bin_dir / "git")
        else:
            os.symlink(self.real_git, bin_dir / "git")
        env = {
            "HOME": str(self.tmp / "home"),
            "PATH": f"{bin_dir}:/usr/bin:/bin",
            "OCR_HOME": str(self.ocr_home),
            "OCR_PR_CACHE_DIR": str(self.cache_dir),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": f"url.{self.upstream_dir}.insteadOf",
            "GIT_CONFIG_VALUE_0": "https://github.com/acme/app.git",
            "FAKE_OCR_LOG": str(self.tmp / "ocr.log"),
            "FAKE_OCR_RULE_OUT": str(self.tmp / "captured-rule.json"),
            "FAKE_OCR_CHECK_NO_WORKTREE_RULE": "1",
        }
        if path_only:
            env["OCR_PR_PATH_ONLY"] = "1"
        return env

    def run_script(
        self, args: list[str], env: dict[str, str], cwd: Path | None = None
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPT_PATH), *args],
            cwd=str(cwd or self.repo_dir),
            env=env,
            capture_output=True,
            text=True,
        )

    def test_invalid_arguments_exit_2(self) -> None:
        env = self.base_env(with_ocr=False)
        for bad in (
            ["--repo", "../evil", "--pr", "1"],
            ["--repo", "-bad/repo", "--pr", "1"],
            ["--repo", "acme/app", "--pr", "0"],
            ["--repo", "acme/app", "--pr", "1", "--base", "--flag"],
            ["--repo", "acme/app", "--pr", "1", "--timeout", "0"],
            ["--repo", "acme/app", "--pr", "1", "--save", "--output", "/tmp/x.json"],
        ):
            res = self.run_script(bad, env)
            self.assertEqual(res.returncode, 2, f"expected exit 2 for {bad}, got {res.returncode}: {res.stderr}")

    def test_fallback_when_ocr_missing(self) -> None:
        env = self.base_env(with_ocr=False)
        res = self.run_script(
            ["--repo", "acme/app", "--pr", "12", "--base", self.base_sha, "--pr-base", self.base_sha, "--head", self.head_sha],
            env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "fallback")
        self.assertEqual(data["reason"], "ocr_not_installed")
        self.assertIn("npm install -g @alibaba-group/open-code-review", data["hint"])

    def test_fallback_when_git_too_old(self) -> None:
        old_git = self.tmp / "old-git"
        write_executable(old_git, "#!/bin/sh\necho 'git version 2.39.5'\n")
        env = self.base_env(with_ocr=True, custom_git=old_git)
        res = self.run_script(
            ["--repo", "acme/app", "--pr", "12", "--base", self.base_sha, "--pr-base", self.base_sha, "--head", self.head_sha],
            env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "fallback")
        self.assertEqual(data["reason"], "git_too_old")

    def test_missing_pr_base_without_gh_fails_closed(self) -> None:
        env = self.base_env(with_ocr=True)
        res = self.run_script(
            ["--repo", "acme/app", "--pr", "12", "--base", self.pr_commit1, "--head", self.head_sha],
            env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "fallback")
        self.assertEqual(data["reason"], "trusted_base_unavailable")

    def test_unreachable_pr_base_fails_closed_instead_of_loading_pr_rule(self) -> None:
        env = self.base_env(with_ocr=True)
        missing_trusted = "cafebabe" * 5
        res = self.run_script(
            [
                "--repo", "acme/app",
                "--pr", "12",
                "--base", self.pr_commit1,
                "--pr-base", missing_trusted,
                "--head", self.head_sha,
            ],
            env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "fallback")
        self.assertEqual(data["reason"], "trusted_base_unavailable")
        self.assertFalse((self.tmp / "captured-rule.json").exists())

    def test_auto_uses_delegate_without_provider_config_and_protects_rules(self) -> None:
        env = self.base_env(with_ocr=True)
        res = self.run_script(
            [
                "--repo", "acme/app",
                "--pr", "12",
                "--base", self.base_sha,
                "--pr-base", self.base_sha,
                "--head", self.head_sha,
                "--background", "Fix whitespace bug",
            ],
            env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["mode"], "delegate")
        self.assertTrue(data["base_rule_applied"])
        self.assertIn("ocr config provider", data["note"])
        self.assertEqual(data["preview"]["reviewable_count"], 1)
        self.assertEqual(data["rule_groups"][0]["files"], ["app.py"])

        # Base branch rule was passed, NEVER the PR's poisoned rule.
        captured_rule = (self.tmp / "captured-rule.json").read_text(encoding="utf-8")
        self.assertIn("BASE_BRANCH_RULE", captured_rule)
        self.assertNotIn("EVIL_PR_RULE", captured_rule)

        # Policy file modifications (nested sub/.gitignore and .opencodereview/rule.json) were flagged.
        joined_warnings = " ".join(data["warnings"])
        self.assertIn("sub/.gitignore", joined_warnings)
        self.assertIn(".opencodereview/rule.json", joined_warnings)

        # User's working tree remained untouched.
        self.assertEqual((self.repo_dir / "dirty.txt").read_text(encoding="utf-8"), "do-not-touch")

    def test_incremental_review_reads_rule_from_pr_base_and_surfaces_earlier_policy_edits(self) -> None:
        env = self.base_env(with_ocr=True)
        res = self.run_script(
            [
                "--repo", "acme/app",
                "--pr", "12",
                "--pr-base", self.base_sha,
                "--base", self.pr_commit1,
                "--head", self.head_sha,
            ],
            env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["base"], self.pr_commit1)
        self.assertEqual(data["head"], self.head_sha)
        captured_rule = (self.tmp / "captured-rule.json").read_text(encoding="utf-8")
        self.assertIn("BASE_BRANCH_RULE", captured_rule)
        self.assertNotIn("EVIL_PR_RULE", captured_rule)
        joined_warnings = " ".join(data["warnings"])
        self.assertIn(".opencodereview/rule.json", joined_warnings)

    def test_force_push_with_cached_old_head_sharing_ancestor_falls_back_to_pr_base(self) -> None:
        env = self.base_env(with_ocr=True)
        # First review caches pr_commit1 / head_sha.
        first = self.run_script(
            [
                "--repo", "acme/app",
                "--pr", "12",
                "--pr-base", self.base_sha,
                "--base", self.base_sha,
                "--head", self.head_sha,
            ],
            env,
        )
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(json.loads(first.stdout)["status"], "ok")

        # Now PR was force-pushed to rewritten_head_sha; head_sha is still in cache and
        # shares base_sha as common ancestor, but is NOT an ancestor of rewritten_head_sha!
        second = self.run_script(
            [
                "--repo", "acme/app",
                "--pr", "12",
                "--pr-base", self.base_sha,
                "--base", self.head_sha,
                "--head", self.rewritten_head_sha,
            ],
            env,
        )
        self.assertEqual(second.returncode, 0, second.stderr)
        data = json.loads(second.stdout)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["base"], self.base_sha)
        self.assertEqual(data["head"], self.rewritten_head_sha)
        self.assertTrue(any("不是当前 PR 提交的祖先" in w for w in data["warnings"]))

    def test_inherited_git_env_vars_cannot_escape_cache_and_hooks_are_hardened(self) -> None:
        env = self.base_env(with_ocr=True)
        # Poison the caller environment with GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE pointing at caller repo.
        env["GIT_DIR"] = str(self.repo_dir / ".git")
        env["GIT_WORK_TREE"] = str(self.repo_dir)
        env["GIT_INDEX_FILE"] = str(self.repo_dir / ".git" / "index")
        res = self.run_script(
            [
                "--repo", "acme/app",
                "--pr", "12",
                "--pr-base", self.base_sha,
                "--base", self.base_sha,
                "--head", self.head_sha,
            ],
            env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "ok")

        # Caller's repo must NOT receive refs/pr/12/*.
        caller_refs = git(self.repo_dir, "for-each-ref", "refs/pr/")
        self.assertEqual(caller_refs, "")

        # Cache repo's local config must suppress hooks and maintenance for OCR's own git subprocesses.
        cache_repo = self.cache_dir / "aries-pr-watch" / "repos" / "acme__app"
        self.assertEqual(git(cache_repo, "config", "--local", "core.hooksPath"), os.devnull)
        self.assertEqual(git(cache_repo, "config", "--local", "maintenance.auto"), "false")

        # OCR subprocess must run in cache_repo with Git isolation vars AND GIT_CONFIG_COUNT stripped.
        entries = [json.loads(line) for line in (self.tmp / "ocr.log").read_text(encoding="utf-8").splitlines()]
        self.assertTrue(entries)
        for entry in entries:
            self.assertEqual(Path(entry["cwd"]).resolve(), cache_repo.resolve())
            self.assertIsNone(entry["env"]["GIT_DIR"])
            self.assertIsNone(entry["env"]["GIT_WORK_TREE"])
            self.assertIsNone(entry["env"]["GIT_INDEX_FILE"])
            self.assertIsNone(entry["env"]["GIT_CONFIG_COUNT"])

    def test_save_creates_private_unique_files(self) -> None:
        (self.ocr_home / "config.json").write_text(json.dumps({"provider": "anthropic"}), encoding="utf-8")
        env = self.base_env(with_ocr=True)
        res1 = self.run_script(
            [
                "--repo", "acme/app",
                "--pr", "12",
                "--pr-base", self.base_sha,
                "--base", self.base_sha,
                "--head", self.head_sha,
                "--effort", "high",
                "--save",
            ],
            env,
        )
        res2 = self.run_script(
            [
                "--repo", "acme/app",
                "--pr", "12",
                "--pr-base", self.base_sha,
                "--base", self.base_sha,
                "--head", self.head_sha,
                "--save",
            ],
            env,
        )
        self.assertEqual(res1.returncode, 0, res1.stderr)
        self.assertEqual(res2.returncode, 0, res2.stderr)
        s1 = json.loads(res1.stdout)
        s2 = json.loads(res2.stdout)
        try:
            self.assertEqual(s1["status"], "ok")
            self.assertEqual(s1["mode"], "native")
            self.assertEqual(s1["comment_count"], 1)
            self.assertTrue(s1["has_analysis"])
            self.assertNotEqual(s1["output_path"], s2["output_path"])
            self.assertNotEqual(s1["cleanup_dir"], s2["cleanup_dir"])
            p1 = Path(s1["output_path"])
            d1 = Path(s1["cleanup_dir"])
            self.assertEqual(stat.S_IMODE(d1.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(p1.stat().st_mode), 0o600)
            full = json.loads(p1.read_text(encoding="utf-8"))
            self.assertEqual(full["review"]["comments"][0]["path"], "app.py")
            self.assertIn("--effort", (self.tmp / "ocr.log").read_text(encoding="utf-8"))
        finally:
            shutil.rmtree(s1["cleanup_dir"], ignore_errors=True)
            shutil.rmtree(s2["cleanup_dir"], ignore_errors=True)

    def test_unwritable_or_symlink_output_returns_json_fallback_without_traceback(self) -> None:
        # 1) Symlink target is refused cleanly without traceback.
        env = self.base_env(with_ocr=True)
        victim = self.tmp / "victim.txt"
        victim.write_text("original", encoding="utf-8")
        link = self.tmp / "out-link.json"
        os.symlink(victim, link)
        res = self.run_script(
            [
                "--repo", "acme/app",
                "--pr", "12",
                "--pr-base", self.base_sha,
                "--base", self.base_sha,
                "--head", self.head_sha,
                "--output", str(link),
            ],
            env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "fallback")
        self.assertEqual(data["reason"], "output_write_failed")
        self.assertEqual(victim.read_text(encoding="utf-8"), "original")

        # 2) Unwritable output during ocr_not_installed still emits JSON fallback to stdout.
        env_missing = self.base_env(with_ocr=False)
        not_a_dir = self.tmp / "file-blocking-dir"
        not_a_dir.write_text("x", encoding="utf-8")
        res2 = self.run_script(
            [
                "--repo", "acme/app",
                "--pr", "12",
                "--pr-base", self.base_sha,
                "--base", self.base_sha,
                "--head", self.head_sha,
                "--output", str(not_a_dir / "nested.json"),
            ],
            env_missing,
        )
        self.assertEqual(res2.returncode, 0, res2.stderr)
        data2 = json.loads(res2.stdout)
        self.assertEqual(data2["status"], "fallback")
        self.assertEqual(data2["reason"], "ocr_not_installed")
        self.assertTrue(any("写入输出文件失败" in w for w in data2["warnings"]))

    def test_ocr_discovered_outside_path_finds_sibling_runtime(self) -> None:
        # Simulate npm-installed ocr inside ~/.nvm/versions/node/v22.0.0/bin/ using `#!/usr/bin/env fake-node-rt`.
        fake_home = self.tmp / "nvm-home"
        nvm_bin = fake_home / ".nvm" / "versions" / "node" / "v22.0.0" / "bin"
        nvm_bin.mkdir(parents=True)
        write_executable(
            nvm_bin / "fake-node-rt",
            f"#!/bin/sh\nexec {sys.executable} \"$@\"\n",
        )
        ocr_launcher = FAKE_OCR_SCRIPT.replace("#!/usr/bin/env python3", "#!/usr/bin/env fake-node-rt", 1)
        write_executable(nvm_bin / "ocr", ocr_launcher)

        env = self.base_env(with_ocr=False, path_only=False)
        env["HOME"] = str(fake_home)
        res = self.run_script(
            [
                "--repo", "acme/app",
                "--pr", "12",
                "--pr-base", self.base_sha,
                "--base", self.base_sha,
                "--head", self.head_sha,
            ],
            env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["mode"], "delegate")

    def test_native_retries_without_analysis_on_older_ocr(self) -> None:
        (self.ocr_home / "config.json").write_text(json.dumps({"provider": "openai"}), encoding="utf-8")
        env = self.base_env(with_ocr=True)
        env["FAKE_OCR_NO_ANALYSIS"] = "1"
        res = self.run_script(
            ["--repo", "acme/app", "--pr", "12", "--pr-base", self.base_sha, "--base", self.base_sha, "--head", self.head_sha],
            env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["mode"], "native")
        self.assertTrue(any("--analysis" in w for w in data["warnings"]))

    def test_auto_degrades_from_failed_native_to_delegate(self) -> None:
        (self.ocr_home / "config.json").write_text(json.dumps({"provider": "openai"}), encoding="utf-8")
        env = self.base_env(with_ocr=True)
        env["FAKE_OCR_FAIL_NATIVE"] = "1"
        res = self.run_script(
            ["--repo", "acme/app", "--pr", "12", "--pr-base", self.base_sha, "--base", self.base_sha, "--head", self.head_sha],
            env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["mode"], "delegate")
        self.assertTrue(any("已自动降级为 delegate 模式" in w for w in data["warnings"]))

        res_strict = self.run_script(
            [
                "--repo", "acme/app",
                "--pr", "12",
                "--pr-base", self.base_sha,
                "--base", self.base_sha,
                "--head", self.head_sha,
                "--mode", "native",
            ],
            env,
        )
        self.assertEqual(res_strict.returncode, 0, res_strict.stderr)
        strict_data = json.loads(res_strict.stdout)
        self.assertEqual(strict_data["status"], "fallback")
        self.assertEqual(strict_data["reason"], "ocr_native_failed")

    def test_unreachable_incremental_base_falls_back_to_pr_base(self) -> None:
        env = self.base_env(with_ocr=True)
        missing_sha = "deadbeef" * 5
        res = self.run_script(
            [
                "--repo", "acme/app",
                "--pr", "12",
                "--base", missing_sha,
                "--pr-base", self.base_sha,
                "--head", self.head_sha,
            ],
            env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["base"], self.base_sha)
        self.assertTrue(any("deadbeef" in w for w in data["warnings"]))

    def test_empty_preview_skips_delegate_rule_call(self) -> None:
        env = self.base_env(with_ocr=True)
        env["FAKE_OCR_EMPTY_PREVIEW"] = "1"
        res = self.run_script(
            ["--repo", "acme/app", "--pr", "12", "--pr-base", self.base_sha, "--base", self.base_sha, "--head", self.head_sha],
            env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["mode"], "delegate")
        self.assertEqual(data["rule_groups"], [])
        log = (self.tmp / "ocr.log").read_text(encoding="utf-8")
        self.assertNotIn('"rule"', log)

    def test_cross_repo_fetch_via_gh_metadata_without_local_checkout(self) -> None:
        fake_gh = f"""#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args[:2] == ["pr", "view"]:
    print(json.dumps({{
        "url": "https://github.com/acme/app/pull/12",
        "state": "OPEN",
        "baseRefName": "main",
        "baseRefOid": "{self.base_sha}",
        "headRefOid": "{self.head_sha}",
        "title": "Fix cross-repo bug",
    }}))
    sys.exit(0)
if args[:3] == ["config", "get", "git_protocol"]:
    print("https")
    sys.exit(0)
sys.exit(0)
"""
        other_cwd = self.tmp / "unrelated-dir"
        other_cwd.mkdir()
        env = self.base_env(with_ocr=True, fake_gh=fake_gh)
        res = self.run_script(["--repo", "acme/app", "--pr", "12"], env, cwd=other_cwd)
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["mode"], "delegate")
        self.assertEqual(data["base"], self.base_sha)
        self.assertEqual(data["head"], self.head_sha)
        self.assertTrue(data["base_rule_applied"])

    def test_cache_directories_enforce_owner_only_permissions_without_altering_override_root(self) -> None:
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        os.chmod(self.cache_dir, 0o770)
        env = self.base_env(with_ocr=True)
        old_umask = os.umask(0o022)
        try:
            res = self.run_script(
                [
                    "--repo", "acme/app",
                    "--pr", "12",
                    "--pr-base", self.base_sha,
                    "--base", self.base_sha,
                    "--head", self.head_sha,
                ],
                env,
            )
        finally:
            os.umask(old_umask)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(json.loads(res.stdout)["status"], "ok")
        # Caller-provided override root keeps its existing 0770 mode.
        self.assertEqual(stat.S_IMODE(self.cache_dir.stat().st_mode), 0o770)
        plugin_root = self.cache_dir / "aries-pr-watch"
        repos_root = plugin_root / "repos"
        cache_repo = repos_root / "acme__app"
        lock_file = repos_root / "acme__app.lock"
        self.assertEqual(stat.S_IMODE(plugin_root.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(repos_root.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(cache_repo.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(lock_file.stat().st_mode), 0o600)

    def test_relative_cache_override_never_dirties_cwd_and_passes_absolute_repo(self) -> None:
        env = self.base_env(with_ocr=True)
        env["OCR_PR_CACHE_DIR"] = "rel-cache"
        res = self.run_script(
            [
                "--repo", "acme/app",
                "--pr", "12",
                "--pr-base", self.base_sha,
                "--base", self.base_sha,
                "--head", self.head_sha,
            ],
            env,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        data = json.loads(res.stdout)
        self.assertEqual(data["status"], "ok")
        self.assertFalse((self.repo_dir / "rel-cache").exists())
        self.assertTrue(any("不是绝对路径" in w for w in data["warnings"]))
        entries = [json.loads(line) for line in (self.tmp / "ocr.log").read_text(encoding="utf-8").splitlines()]
        self.assertTrue(entries)
        for entry in entries:
            repo_arg = entry["args"][entry["args"].index("--repo") + 1]
            self.assertTrue(os.path.isabs(repo_arg), f"expected absolute --repo, got {repo_arg!r}")
            self.assertEqual(Path(repo_arg).resolve(), Path(entry["cwd"]).resolve())

    def test_merge_rule_groups_deduplicates_across_batches(self) -> None:
        mod = load_module()
        merged = mod.merge_rule_groups(
            [
                {"rule": "R1", "files": ["a.py", "b.py"]},
                {"rule": "R2", "files": ["c.rs"]},
                {"rule": "R1", "files": ["b.py", "d.py"]},
            ]
        )
        self.assertEqual(len(merged), 2)
        self.assertEqual(merged[0]["files"], ["a.py", "b.py", "d.py"])
        self.assertEqual(merged[1]["files"], ["c.rs"])


if __name__ == "__main__":
    unittest.main()
