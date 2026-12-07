#!/usr/bin/env python3
"""Open Code Review (ocr) 辅助脚本：为 GitHub PR 值守提供隔离拉取、规则防投毒与自动降级。

只依赖 Python 3 标准库。始终向 stdout 输出单个 JSON 对象，且在环境不满足或执行异常时
返回 `status: "fallback"`（退出码 0），让调用方无感退回默认 review 流程；仅在命令行参数
本身非法时返回非零退出码（2）。
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path
from typing import Any

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    fcntl = None  # type: ignore[assignment]

REPO_RE = re.compile(r"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$")
PR_RE = re.compile(r"^[1-9][0-9]*$")
SHA_RE = re.compile(r"^[0-9a-fA-F]{40}$")
GIT_VERSION_RE = re.compile(r"git version (\d+)\.(\d+)")
PR_URL_RE = re.compile(r"^https://github\.com/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)/pull/([1-9][0-9]*)/?$")

MIN_GIT_VERSION = (2, 41)
MAX_BACKGROUND_CHARS = 6000
RULE_BATCH_SIZE = 100
INSTALL_HINT = (
    "安装 ocr：npm install -g @alibaba-group/open-code-review（需要 git >= 2.41）；"
    "如需完整审查引擎请再运行 ocr config provider 配置模型，或在自动化设置里关闭 ocr 开关"
)
NATIVE_HINT = "当前仅使用 ocr 文件筛选与规则分批（delegate）；如需完整审查引擎请运行 ocr config provider"

# Repository-selection and view-altering Git env vars that must never bleed into
# isolated cache operations or OCR subprocesses.
GIT_ISOLATION_ENV_VARS = frozenset(
    {
        "GIT_DIR",
        "GIT_COMMON_DIR",
        "GIT_WORK_TREE",
        "GIT_IMPLICIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
        "GIT_PREFIX",
        "GIT_SUPER_PREFIX",
        "GIT_GRAFT_FILE",
        "GIT_SHALLOW_FILE",
        "GIT_REPLACE_REF_BASE",
        "GIT_NO_REPLACE_OBJECTS",
        "GIT_ATTR_SOURCE",
        "GIT_ATTR_NOSYSTEM",
        "GIT_LITERAL_PATHSPECS",
        "GIT_GLOB_PATHSPECS",
        "GIT_NOGLOB_PATHSPECS",
        "GIT_ICASE_PATHSPECS",
    }
)

# Additional config override vars rejected by OCR's git runner (`UnsupportedViewError`).
GIT_CONFIG_OVERRIDE_VARS = frozenset(
    {
        "GIT_CONFIG",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_COUNT",
    }
)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run Open Code Review (ocr) against a GitHub PR in an isolated git cache."
    )
    parser.add_argument("--repo", default="", help="GitHub repository in OWNER/REPO format")
    parser.add_argument("--pr", default="", help="Pull request number")
    action_group = parser.add_mutually_exclusive_group()
    action_group.add_argument(
        "--check",
        action="store_true",
        help="Check local ocr/git availability and model configuration, emit one status JSON object, and exit 0",
    )
    action_group.add_argument(
        "--install",
        action="store_true",
        help="Install @alibaba-group/open-code-review globally via npm, emit one result JSON object",
    )
    action_group.add_argument(
        "--remove",
        action="store_true",
        help="Uninstall @alibaba-group/open-code-review globally via npm, emit one result JSON object",
    )
    parser.add_argument("--base", default="", help="Diff start commit SHA (40-hex; defaults to PR baseRefOid)")
    parser.add_argument("--head", default="", help="PR head commit SHA (40-hex; defaults to PR headRefOid)")
    parser.add_argument(
        "--pr-base",
        default="",
        help="Trusted PR target branch baseRefOid (40-hex; used for repo rules and force-push fallback)",
    )
    parser.add_argument("--background", default="", help="Short business context passed to ocr")
    parser.add_argument(
        "--mode",
        choices=("auto", "native", "delegate"),
        default="auto",
        help="Execution mode (default: auto)",
    )
    parser.add_argument(
        "--effort",
        choices=("low", "medium", "high"),
        default="",
        help="Optional effort level passed to ocr review",
    )
    parser.add_argument(
        "--timeout",
        type=int,
        default=600,
        help="Timeout in seconds for ocr review (default: 600)",
    )
    output_group = parser.add_mutually_exclusive_group()
    output_group.add_argument("--output", default="", help="Optional path to write full JSON output")
    output_group.add_argument(
        "--save",
        action="store_true",
        help="Write full JSON output to a private per-invocation temporary directory and print summary",
    )
    args = parser.parse_args(argv)

    if args.check or args.install or args.remove:
        return args

    if not args.repo:
        parser.error("--repo is required unless --check/--install/--remove is set")
    if not args.pr:
        parser.error("--pr is required unless --check/--install/--remove is set")

    repo_err = validate_repo(args.repo)
    if repo_err:
        parser.error(repo_err)
    if not PR_RE.fullmatch(args.pr):
        parser.error("--pr must be a positive integer")
    for flag, value in (("--base", args.base), ("--head", args.head), ("--pr-base", args.pr_base)):
        if value and not SHA_RE.fullmatch(value):
            parser.error(f"{flag} must be a 40-character commit SHA")
    if args.timeout <= 0:
        parser.error("--timeout must be a positive integer")

    args.base = args.base.lower()
    args.head = args.head.lower()
    args.pr_base = args.pr_base.lower()
    return args


def validate_repo(repo: str) -> str | None:
    if not REPO_RE.fullmatch(repo):
        return f"invalid --repo {repo!r}: expected OWNER/REPO"
    owner, name = repo.split("/", 1)
    for part in (owner, name):
        if part in (".", "..") or part.startswith("-") or ".." in part:
            return f"invalid --repo {repo!r}: unsafe path segment"
    return None


def sanitize_background(text: str) -> str:
    if not text:
        return ""
    cleaned = "".join(ch for ch in text if ch in ("\n", "\t") or ord(ch) >= 32)
    cleaned = cleaned.strip()
    if len(cleaned) > MAX_BACKGROUND_CHARS:
        cleaned = cleaned[:MAX_BACKGROUND_CHARS].rstrip()
    return cleaned


def clean_git_env(base_env: dict[str, str], *, strip_config_overrides: bool = False) -> dict[str, str]:
    cleaned = {k: v for k, v in base_env.items() if k not in GIT_ISOLATION_ENV_VARS}
    if strip_config_overrides:
        for key in list(cleaned):
            if (
                key in GIT_CONFIG_OVERRIDE_VARS
                or key.startswith("GIT_CONFIG_KEY_")
                or key.startswith("GIT_CONFIG_VALUE_")
            ):
                cleaned.pop(key, None)
    return cleaned


def prepend_path(env: dict[str, str], dirs: list[str]) -> dict[str, str]:
    existing = [p for p in env.get("PATH", "").split(os.pathsep) if p]
    ordered: list[str] = []
    seen: set[str] = set()
    for entry in [*dirs, *existing]:
        if entry and entry not in seen:
            ordered.append(entry)
            seen.add(entry)
    out = dict(env)
    out["PATH"] = os.pathsep.join(ordered)
    return out


def extra_bin_dirs(env: dict[str, str]) -> list[str]:
    if env.get("OCR_PR_PATH_ONLY") == "1":
        return []
    home_raw = env.get("HOME", "").strip()
    home = Path(home_raw).expanduser() if home_raw else Path.home()
    dirs = [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        str(home / ".local" / "bin"),
        str(home / ".npm-global" / "bin"),
        str(home / ".volta" / "bin"),
        str(home / ".asdf" / "shims"),
    ]
    nvm_bins = sorted(glob.glob(str(home / ".nvm" / "versions" / "node" / "*" / "bin")), reverse=True)
    dirs.extend(nvm_bins)
    return dirs


def find_bin(name: str, env: dict[str, str]) -> str | None:
    found = shutil.which(name, path=env.get("PATH"))
    if found:
        return found
    for directory in extra_bin_dirs(env):
        candidate = os.path.join(directory, name)
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def parse_git_version(text: str) -> tuple[int, int] | None:
    match = GIT_VERSION_RE.search(text or "")
    if not match:
        return None
    return int(match.group(1)), int(match.group(2))


def check_git_version(git_bin: str, env: dict[str, str]) -> tuple[bool, str]:
    try:
        res = run_cmd([git_bin, "--version"], env=env, timeout=10)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return False, str(exc)
    raw = (res.stdout or res.stderr or "").strip()
    parsed = parse_git_version(raw)
    if res.returncode != 0 or parsed is None:
        return False, raw or "unknown"
    return parsed >= MIN_GIT_VERSION, raw


def has_native_config(env: dict[str, str]) -> bool:
    if all(env.get(k, "").strip() for k in ("OCR_LLM_URL", "OCR_LLM_TOKEN", "OCR_LLM_MODEL")):
        return True
    if all(env.get(k, "").strip() for k in ("ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL")):
        return True

    ocr_home_raw = env.get("OCR_HOME", "").strip()
    if ocr_home_raw:
        ocr_home = Path(ocr_home_raw).expanduser()
    else:
        home_raw = env.get("HOME", "").strip()
        ocr_home = (Path(home_raw).expanduser() if home_raw else Path.home()) / ".opencodereview"

    cfg_path = ocr_home / "config.json"
    if cfg_path.is_file():
        try:
            cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            cfg = None
        if isinstance(cfg, dict):
            provider = cfg.get("provider")
            if isinstance(provider, str) and provider.strip():
                return True
            llm = cfg.get("llm")
            if isinstance(llm, dict):
                url = llm.get("url")
                model = llm.get("model")
                if isinstance(url, str) and url.strip() and isinstance(model, str) and model.strip():
                    return True

    chatgpt_auth = ocr_home / "chatgpt-auth.json"
    if chatgpt_auth.is_file():
        try:
            auth_data = json.loads(chatgpt_auth.read_text(encoding="utf-8"))
            if isinstance(auth_data, dict) and bool(auth_data):
                return True
        except (OSError, ValueError):
            pass

    return False


def short_err(text: str, limit: int = 400) -> str:
    cleaned = " ".join((text or "").strip().split())
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[:limit].rstrip() + "..."


def run_cmd(
    argv: list[str],
    *,
    cwd: str | Path | None = None,
    env: dict[str, str] | None = None,
    timeout: int | None = 120,
) -> subprocess.CompletedProcess[str]:
    # Keep subprocesses in the caller's process group (no start_new_session) so a
    # parent supervisor such as aries-service can terminate the entire tree on timeout
    # or cancellation without stranding child/npm processes.
    return subprocess.run(
        argv,
        cwd=str(cwd) if cwd is not None else None,
        env=env,
        capture_output=True,
        text=True,
        errors="replace",
        timeout=timeout,
    )


def git_argv(git_bin: str, repo_dir: Path | None, *args: str, extra_cfg: list[str] | None = None) -> list[str]:
    cmd = [git_bin]
    if repo_dir is not None:
        cmd.extend(["-C", str(repo_dir)])
    cmd.extend(["-c", f"core.hooksPath={os.devnull}", "-c", "maintenance.auto=false", "-c", "gc.auto=0"])
    if extra_cfg:
        cmd.extend(extra_cfg)
    cmd.extend(args)
    return cmd


def lookup_pr_metadata(gh_bin: str, repo: str, pr: str, env: dict[str, str]) -> dict[str, str]:
    res = run_cmd(
        [
            gh_bin,
            "pr",
            "view",
            pr,
            "--repo",
            f"github.com/{repo}",
            "--json",
            "url,state,baseRefName,baseRefOid,headRefOid,title",
        ],
        env=env,
        timeout=30,
    )
    if res.returncode != 0:
        raise RuntimeError(f"gh pr view failed: {short_err(res.stderr or res.stdout)}")
    try:
        data = json.loads(res.stdout)
    except ValueError as exc:
        raise RuntimeError(f"gh pr view returned invalid JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise RuntimeError("gh pr view did not return a JSON object")

    match = PR_URL_RE.fullmatch(str(data.get("url", "")))
    if not match or match.group(1).lower() != repo.lower() or match.group(2) != pr:
        raise RuntimeError("gh pr view returned a mismatched PR identity")

    base_oid = str(data.get("baseRefOid", "")).lower()
    head_oid = str(data.get("headRefOid", "")).lower()
    if not (SHA_RE.fullmatch(base_oid) and SHA_RE.fullmatch(head_oid)):
        raise RuntimeError("gh pr view did not return valid baseRefOid/headRefOid")

    return {
        "base": base_oid,
        "head": head_oid,
        "base_ref": str(data.get("baseRefName", "")),
        "title": str(data.get("title", "")),
        "state": str(data.get("state", "")),
    }


def match_local_repo(git_bin: str, cwd: Path, repo: str, env: dict[str, str]) -> tuple[Path | None, str | None]:
    try:
        top = run_cmd(git_argv(git_bin, cwd, "rev-parse", "--show-toplevel"), env=env, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return None, None
    if top.returncode != 0 or not top.stdout.strip():
        return None, None
    local_root = Path(top.stdout.strip())
    try:
        remotes = run_cmd(
            git_argv(git_bin, local_root, "config", "--local", "--get-regexp", r"^remote\..*\.url$"),
            env=env,
            timeout=10,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None, None
    if remotes.returncode != 0:
        return None, None

    pattern = re.compile(
        rf"^(?:git@github\.com:|(?:https://|ssh://git@)github\.com/){re.escape(repo)}(?:\.git)?/?$",
        re.IGNORECASE,
    )
    for line in remotes.stdout.splitlines():
        _, _, url = line.partition(" ")
        url = url.strip()
        if pattern.fullmatch(url):
            return local_root, url
    return None, None


def choose_remote_url(gh_bin: str | None, repo: str, local_remote_url: str | None, env: dict[str, str]) -> str:
    if local_remote_url:
        return local_remote_url
    if gh_bin:
        try:
            res = run_cmd([gh_bin, "config", "get", "git_protocol", "--host", "github.com"], env=env, timeout=10)
            if res.returncode == 0 and res.stdout.strip().lower() == "ssh":
                return f"git@github.com:{repo}.git"
        except (OSError, subprocess.TimeoutExpired):
            pass
    return f"https://github.com/{repo}.git"


def github_fetch_cfg(remote_url: str, gh_bin: str | None) -> list[str]:
    if gh_bin and remote_url.lower().startswith("https://github.com/"):
        return [
            "-c",
            "credential.https://github.com.helper=",
            "-c",
            "credential.https://github.com.helper=!gh auth git-credential",
        ]
    return []


@contextmanager
def repo_lock(lock_path: Path):
    if fcntl is None:
        yield
        return
    if lock_path.is_symlink():
        raise OSError(f"refusing symlinked lock file: {lock_path}")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(lock_path), flags, 0o600)
    try:
        try:
            os.fchmod(fd, 0o600)
        except OSError:
            pass
        fh = os.fdopen(fd, "r+", encoding="utf-8")
    except Exception:
        os.close(fd)
        raise
    with fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


def ensure_private_dir(path: Path) -> None:
    """Create or verify a non-symlink directory owned by the current user with mode 0700."""
    if path.is_symlink():
        raise OSError(f"refusing symlinked cache directory: {path}")
    if not path.exists():
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.is_symlink() or not path.is_dir():
        raise OSError(f"cache path is not a directory: {path}")
    st = os.lstat(path)
    if hasattr(os, "getuid") and st.st_uid != os.getuid():
        raise OSError(f"cache directory owned by uid {st.st_uid}, expected {os.getuid()}: {path}")
    os.chmod(path, 0o700)
    st_after = os.lstat(path)
    if st_after.st_mode & 0o077:
        raise OSError(f"failed to restrict permissions on {path}")


def resolve_cache_repo(repo: str, env: dict[str, str], warnings: list[str]) -> tuple[Path, Path | None]:
    """Returns (absolute_repo_dir, temp_root_to_cleanup_or_None)."""
    safe_key = repo.replace("/", "__")
    custom = env.get("OCR_PR_CACHE_DIR", "").strip()
    base_dir: Path | None = None
    if custom:
        candidate = Path(custom).expanduser()
        if candidate.is_absolute():
            base_dir = candidate / "aries-pr-watch" / "repos"
        else:
            warnings.append(f"OCR_PR_CACHE_DIR（{custom}）不是绝对路径，已改用独立临时缓存目录以避免污染当前工作区")
    else:
        xdg = env.get("XDG_CACHE_HOME", "").strip()
        xdg_path = Path(xdg).expanduser() if xdg else None
        if xdg_path is not None and xdg_path.is_absolute():
            base_dir = xdg_path / "aries-pr-watch" / "repos"
        else:
            home_raw = env.get("HOME", "").strip()
            home = Path(home_raw).expanduser() if home_raw else Path.home()
            if home.is_absolute():
                base_dir = home / ".cache" / "aries-pr-watch" / "repos"

    if base_dir is not None:
        try:
            if base_dir.parent.name == "aries-pr-watch":
                ensure_private_dir(base_dir.parent)
            ensure_private_dir(base_dir)
            repo_dir = base_dir / safe_key
            ensure_private_dir(repo_dir)
            fd, probe_name = tempfile.mkstemp(prefix=".write-probe-", dir=str(base_dir))
            os.close(fd)
            Path(probe_name).unlink(missing_ok=True)
            return repo_dir.resolve(), None
        except OSError:
            pass

    tmp_root = Path(tempfile.mkdtemp(prefix="aries-ocr-pr-"))
    os.chmod(tmp_root, 0o700)
    repo_dir = tmp_root / safe_key
    ensure_private_dir(repo_dir)
    return repo_dir.resolve(), tmp_root.resolve()


def harden_cache_repo_config(git_bin: str, repo_dir: Path, env: dict[str, str]) -> None:
    """Persist hook/maintenance/fsmonitor suppression in the cache repo's local config.

    This ensures Git subprocesses launched directly by `ocr` also suppress hooks and
    auto-maintenance without relying on GIT_CONFIG_COUNT (which OCR rejects).
    """
    settings = (
        ("core.hooksPath", os.devnull),
        ("maintenance.auto", "false"),
        ("gc.auto", "0"),
        ("core.fsmonitor", "false"),
        ("credential.interactive", "false"),
    )
    for key, value in settings:
        res = run_cmd(git_argv(git_bin, repo_dir, "config", "--local", key, value), env=env, timeout=10)
        if res.returncode != 0:
            raise RuntimeError(f"git config {key} failed: {short_err(res.stderr or res.stdout)}")


def commit_exists(git_bin: str, repo_dir: Path, sha: str, env: dict[str, str]) -> bool:
    res = run_cmd(
        git_argv(git_bin, repo_dir, "rev-parse", "--verify", "--quiet", f"{sha}^{{commit}}"),
        env=env,
        timeout=10,
    )
    return res.returncode == 0 and res.stdout.strip().lower() == sha.lower()


def merge_base_of(git_bin: str, repo_dir: Path, base: str, head: str, env: dict[str, str]) -> str | None:
    res = run_cmd(git_argv(git_bin, repo_dir, "merge-base", base, head), env=env, timeout=15)
    if res.returncode != 0:
        return None
    val = res.stdout.strip().lower()
    return val if SHA_RE.fullmatch(val) else None


def is_ancestor(git_bin: str, repo_dir: Path, older: str, newer: str, env: dict[str, str]) -> bool:
    res = run_cmd(git_argv(git_bin, repo_dir, "merge-base", "--is-ancestor", older, newer), env=env, timeout=15)
    return res.returncode == 0


def ensure_cache_repo_initialized(git_bin: str, repo_dir: Path, env: dict[str, str]) -> None:
    if not (repo_dir / ".git").exists():
        init_res = run_cmd(git_argv(git_bin, None, "init", "--template=", str(repo_dir)), env=env, timeout=30)
        if init_res.returncode != 0:
            raise RuntimeError(f"git init failed: {short_err(init_res.stderr or init_res.stdout)}")
    harden_cache_repo_config(git_bin, repo_dir, env)


def fetch_commits(
    git_bin: str,
    gh_bin: str | None,
    repo_dir: Path,
    repo: str,
    pr: str,
    base: str,
    head: str,
    base_ref: str,
    local_root: Path | None,
    local_remote_url: str | None,
    env: dict[str, str],
) -> None:
    ensure_cache_repo_initialized(git_bin, repo_dir, env)

    # 1) Fast offline seed from matching local repo if commits are already present there.
    if local_root is not None:
        local_specs: list[str] = []
        if not commit_exists(git_bin, repo_dir, base, env) and commit_exists(git_bin, local_root, base, env):
            local_specs.append(f"{base}:refs/pr/{pr}/base")
        if not commit_exists(git_bin, repo_dir, head, env) and commit_exists(git_bin, local_root, head, env):
            local_specs.append(f"{head}:refs/pr/{pr}/head")
        if local_specs:
            run_cmd(
                git_argv(
                    git_bin,
                    repo_dir,
                    "fetch",
                    "--no-tags",
                    "--no-write-fetch-head",
                    "--no-recurse-submodules",
                    str(local_root),
                    *local_specs,
                ),
                env=env,
                timeout=60,
            )

    if commit_exists(git_bin, repo_dir, base, env) and commit_exists(git_bin, repo_dir, head, env):
        return

    # 2) Fetch missing commits from remote.
    remote_url = choose_remote_url(gh_bin, repo, local_remote_url, env)
    fetch_cfg = github_fetch_cfg(remote_url, gh_bin)
    fetch_env = prepend_path(env, [os.path.dirname(gh_bin)] if gh_bin else [])
    fetch_env["GIT_TERMINAL_PROMPT"] = "0"

    def do_fetch(specs: list[str]) -> subprocess.CompletedProcess[str]:
        return run_cmd(
            git_argv(
                git_bin,
                repo_dir,
                "fetch",
                "--no-tags",
                "--no-write-fetch-head",
                "--no-recurse-submodules",
                remote_url,
                *specs,
                extra_cfg=fetch_cfg,
            ),
            env=fetch_env,
            timeout=120,
        )

    specs: list[str] = []
    if not commit_exists(git_bin, repo_dir, base, env):
        specs.append(f"{base}:refs/pr/{pr}/base")
    if not commit_exists(git_bin, repo_dir, head, env):
        specs.append(f"refs/pull/{pr}/head:refs/pr/{pr}/head")
    if specs:
        res = do_fetch(specs)
        if res.returncode != 0:
            if not commit_exists(git_bin, repo_dir, head, env):
                head_res = do_fetch([f"refs/pull/{pr}/head:refs/pr/{pr}/head"])
                if head_res.returncode != 0 and not commit_exists(git_bin, repo_dir, head, env):
                    head_res2 = do_fetch([f"{head}:refs/pr/{pr}/head"])
                    if head_res2.returncode != 0:
                        raise RuntimeError(
                            f"git fetch PR head failed: {short_err(head_res.stderr or head_res2.stderr)}"
                        )
            if not commit_exists(git_bin, repo_dir, base, env):
                base_res = do_fetch([f"{base}:refs/pr/{pr}/base"])
                if base_res.returncode != 0 and base_ref:
                    do_fetch([f"refs/heads/{base_ref}:refs/pr/{pr}/base"])
        elif not commit_exists(git_bin, repo_dir, head, env):
            do_fetch([f"{head}:refs/pr/{pr}/head"])


def fetch_single_commit(
    git_bin: str,
    gh_bin: str | None,
    repo_dir: Path,
    repo: str,
    pr: str,
    sha: str,
    ref_suffix: str,
    base_ref: str,
    local_root: Path | None,
    local_remote_url: str | None,
    env: dict[str, str],
) -> bool:
    if commit_exists(git_bin, repo_dir, sha, env):
        return True
    if local_root is not None and commit_exists(git_bin, local_root, sha, env):
        run_cmd(
            git_argv(
                git_bin,
                repo_dir,
                "fetch",
                "--no-tags",
                "--no-write-fetch-head",
                "--no-recurse-submodules",
                str(local_root),
                f"{sha}:refs/pr/{pr}/{ref_suffix}",
            ),
            env=env,
            timeout=60,
        )
        if commit_exists(git_bin, repo_dir, sha, env):
            return True

    remote_url = choose_remote_url(gh_bin, repo, local_remote_url, env)
    fetch_cfg = github_fetch_cfg(remote_url, gh_bin)
    fetch_env = prepend_path(env, [os.path.dirname(gh_bin)] if gh_bin else [])
    fetch_env["GIT_TERMINAL_PROMPT"] = "0"

    res = run_cmd(
        git_argv(
            git_bin,
            repo_dir,
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            "--no-recurse-submodules",
            remote_url,
            f"{sha}:refs/pr/{pr}/{ref_suffix}",
            extra_cfg=fetch_cfg,
        ),
        env=fetch_env,
        timeout=120,
    )
    if res.returncode != 0 and base_ref:
        run_cmd(
            git_argv(
                git_bin,
                repo_dir,
                "fetch",
                "--no-tags",
                "--no-write-fetch-head",
                "--no-recurse-submodules",
                remote_url,
                f"refs/heads/{base_ref}:refs/pr/{pr}/{ref_suffix}",
                extra_cfg=fetch_cfg,
            ),
            env=fetch_env,
            timeout=120,
        )
    return commit_exists(git_bin, repo_dir, sha, env)


def check_policy_file_changes(
    git_bin: str, repo_dir: Path, start_commit: str, head: str, env: dict[str, str]
) -> list[str]:
    try:
        res = run_cmd(
            git_argv(
                git_bin,
                repo_dir,
                "diff-tree",
                "-r",
                "--no-commit-id",
                "--name-only",
                "--no-renames",
                start_commit,
                head,
                "--",
                ":(top,glob,icase)**/.gitignore",
                ":(top,icase).gitmodules",
                ":(top,glob,icase)**/.gitattributes",
                ":(top,icase).opencodereview/rule.json",
            ),
            env=env,
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired):
        return []
    if res.returncode != 0:
        return []
    return [line.strip() for line in res.stdout.splitlines() if line.strip()]


def extract_base_rule_file(
    git_bin: str, repo_dir: Path, trusted_base: str, temp_dir: Path, env: dict[str, str], warnings: list[str]
) -> Path | None:
    try:
        res = run_cmd(
            git_argv(git_bin, repo_dir, "show", f"{trusted_base}:.opencodereview/rule.json"),
            env=env,
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        warnings.append(f"读取目标分支 .opencodereview/rule.json 超时或失败（{exc}），已改用默认规则")
        return None
    if res.returncode != 0:
        return None
    try:
        parsed = json.loads(res.stdout)
    except ValueError:
        warnings.append("目标分支的 .opencodereview/rule.json 不是合法 JSON，已忽略仓库自定义 ocr 规则")
        return None
    if not isinstance(parsed, dict):
        warnings.append("目标分支的 .opencodereview/rule.json 格式无效，已忽略仓库自定义 ocr 规则")
        return None
    rule_path = temp_dir / "base-rule.json"
    rule_path.write_text(res.stdout, encoding="utf-8")
    return rule_path


def run_native_ocr(
    ocr_bin: str,
    repo_dir: Path,
    base: str,
    head: str,
    rule_file: Path | None,
    background: str,
    effort: str,
    timeout: int,
    temp_dir: Path,
    env: dict[str, str],
) -> tuple[dict[str, Any], list[str]]:
    out_file = temp_dir / "ocr-review.json"
    notes: list[str] = []

    def build_cmd(with_analysis: bool) -> list[str]:
        cmd = [
            ocr_bin,
            "review",
            "--repo",
            str(repo_dir),
            "--from",
            base,
            "--to",
            head,
            "--audience",
            "agent",
            "--format",
            "json",
            "--output",
            str(out_file),
        ]
        if with_analysis:
            cmd.append("--analysis")
        if rule_file is not None:
            cmd.extend(["--rule", str(rule_file)])
        if background:
            cmd.extend(["--background", background])
        if effort:
            cmd.extend(["--effort", effort])
        return cmd

    res = run_cmd(build_cmd(with_analysis=True), cwd=repo_dir, env=env, timeout=timeout)
    combined_err = (res.stderr or "") + "\n" + (res.stdout or "")
    if res.returncode != 0 and "unknown flag" in combined_err.lower() and "analysis" in combined_err.lower():
        out_file.unlink(missing_ok=True)
        notes.append("当前 ocr 版本不支持 --analysis，已自动跳过行为影响分析")
        res = run_cmd(build_cmd(with_analysis=False), cwd=repo_dir, env=env, timeout=timeout)
        combined_err = (res.stderr or "") + "\n" + (res.stdout or "")

    if res.returncode != 0:
        raise RuntimeError(f"ocr review exited {res.returncode}: {short_err(combined_err)}")
    if not out_file.is_file():
        raise RuntimeError("ocr review succeeded without writing output JSON")
    try:
        data = json.loads(out_file.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise RuntimeError(f"failed to parse ocr review JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise RuntimeError("ocr review JSON root is not an object")
    return data, notes


def merge_rule_groups(all_groups: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_rule: dict[str, dict[str, Any]] = {}
    ordered: list[dict[str, Any]] = []
    for group in all_groups:
        if not isinstance(group, dict):
            continue
        rule_text = str(group.get("rule", ""))
        files = [str(f) for f in (group.get("files") or []) if isinstance(f, str)]
        existing = by_rule.get(rule_text)
        if existing is None:
            entry = dict(group)
            entry["files"] = list(dict.fromkeys(files))
            by_rule[rule_text] = entry
            ordered.append(entry)
        else:
            seen = set(existing["files"])
            for path in files:
                if path not in seen:
                    existing["files"].append(path)
                    seen.add(path)
    return ordered


def run_delegate_ocr(
    ocr_bin: str,
    repo_dir: Path,
    base: str,
    head: str,
    rule_file: Path | None,
    background: str,
    env: dict[str, str],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    preview_cmd = [
        ocr_bin,
        "delegate",
        "preview",
        "--repo",
        str(repo_dir),
        "--from",
        base,
        "--to",
        head,
        "--format",
        "json",
    ]
    if rule_file is not None:
        preview_cmd.extend(["--rule", str(rule_file)])
    if background:
        preview_cmd.extend(["--background", background])

    preview_res = run_cmd(preview_cmd, cwd=repo_dir, env=env, timeout=60)
    if preview_res.returncode != 0:
        raise RuntimeError(
            f"ocr delegate preview exited {preview_res.returncode}: {short_err(preview_res.stderr or preview_res.stdout)}"
        )
    try:
        preview = json.loads(preview_res.stdout)
    except ValueError as exc:
        raise RuntimeError(f"failed to parse ocr delegate preview JSON: {exc}") from exc
    if not isinstance(preview, dict):
        raise RuntimeError("ocr delegate preview JSON root is not an object")

    reviewable = preview.get("reviewable_files") or []
    paths = [item["path"] for item in reviewable if isinstance(item, dict) and isinstance(item.get("path"), str)]
    if not paths:
        return preview, []

    collected_groups: list[dict[str, Any]] = []
    for idx in range(0, len(paths), RULE_BATCH_SIZE):
        batch = paths[idx : idx + RULE_BATCH_SIZE]
        rule_cmd = [
            ocr_bin,
            "delegate",
            "rule",
            "--repo",
            str(repo_dir),
            "--from",
            base,
            "--to",
            head,
            "--format",
            "json",
        ]
        if rule_file is not None:
            rule_cmd.extend(["--rule", str(rule_file)])
        rule_cmd.append("--")
        rule_cmd.extend(batch)

        rule_res = run_cmd(rule_cmd, cwd=repo_dir, env=env, timeout=60)
        if rule_res.returncode != 0:
            raise RuntimeError(
                f"ocr delegate rule exited {rule_res.returncode}: {short_err(rule_res.stderr or rule_res.stdout)}"
            )
        try:
            rule_data = json.loads(rule_res.stdout)
        except ValueError as exc:
            raise RuntimeError(f"failed to parse ocr delegate rule JSON: {exc}") from exc
        if isinstance(rule_data, dict):
            groups = rule_data.get("groups") or rule_data.get("rule_groups") or []
            if isinstance(groups, list):
                collected_groups.extend(groups)

    return preview, merge_rule_groups(collected_groups)


def write_private_json(target: Path, content: str) -> None:
    if target.is_symlink():
        raise OSError(f"refusing to write through symlink: {target}")
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
    tmp_path = Path(tmp_name)
    try:
        try:
            os.fchmod(fd, 0o600)
        except OSError:
            pass
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
        os.replace(tmp_path, target)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def build_summary(payload: dict[str, Any], output_path: Path, cleanup_dir: Path | None = None) -> dict[str, Any]:
    summary: dict[str, Any] = {
        "status": payload.get("status"),
        "output_path": str(output_path),
    }
    if cleanup_dir is not None:
        summary["cleanup_dir"] = str(cleanup_dir)
    for key in ("mode", "repo", "pr", "base", "head", "merge_base", "reason", "message", "hint", "note", "warnings"):
        if key in payload and payload[key] not in (None, "", []):
            summary[key] = payload[key]
    if payload.get("mode") == "native" and isinstance(payload.get("review"), dict):
        review = payload["review"]
        comments = review.get("comments")
        if isinstance(comments, list):
            summary["comment_count"] = len(comments)
        if isinstance(review.get("review_status"), str):
            summary["review_status"] = review["review_status"]
        summary["has_analysis"] = bool(review.get("analysis"))
    elif payload.get("mode") == "delegate" and isinstance(payload.get("preview"), dict):
        preview = payload["preview"]
        summary["reviewable_count"] = preview.get("reviewable_count", len(preview.get("reviewable_files") or []))
        summary["excluded_count"] = preview.get("excluded_count", len(preview.get("excluded_files") or []))
        summary["rule_group_count"] = len(payload.get("rule_groups") or [])
    return summary


def emit_result(payload: dict[str, Any], output_path: str, *, save_private: bool = False, pr: str = "") -> int:
    serialized = json.dumps(payload, ensure_ascii=False, indent=2)
    if not output_path and not save_private:
        print(serialized)
        return 0

    cleanup_dir: Path | None = None
    try:
        if save_private:
            cleanup_dir = Path(tempfile.mkdtemp(prefix=f"aries-ocr-pr-{pr or 'run'}-"))
            os.chmod(cleanup_dir, 0o700)
            target = cleanup_dir / "result.json"
            fd = os.open(str(target), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(serialized)
                fh.flush()
        else:
            target = Path(output_path)
            write_private_json(target, serialized)
    except OSError as exc:
        if cleanup_dir is not None:
            shutil.rmtree(cleanup_dir, ignore_errors=True)
        # Never escape with a traceback on unwritable output path; emit clean JSON directly to stdout.
        if payload.get("status") == "fallback":
            degraded = dict(payload)
            existing_warnings = list(degraded.get("warnings") or [])
            existing_warnings.append(f"写入输出文件失败（{exc}），已直接输出到 stdout")
            degraded["warnings"] = existing_warnings
            print(json.dumps(degraded, ensure_ascii=False, indent=2))
            return 0
        print(
            json.dumps(
                fallback(
                    "output_write_failed",
                    f"写入 ocr 结果文件失败（{exc}），已退回默认 review 流程",
                    "请检查输出目录权限或改用 --save",
                ),
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    print(json.dumps(build_summary(payload, target, cleanup_dir), ensure_ascii=False, indent=2))
    return 0


def fallback(reason: str, message: str, hint: str = "", **extra: Any) -> dict[str, Any]:
    data: dict[str, Any] = {"status": "fallback", "reason": reason, "message": message}
    if hint:
        data["hint"] = hint
    data.update({k: v for k, v in extra.items() if v not in (None, "", [])})
    return data


def _probe_ocr_version(ocr_bin: str, env: dict[str, str]) -> tuple[bool, str, str]:
    try:
        ver_res = run_cmd([ocr_bin, "--version"], env=env, timeout=5)
    except subprocess.TimeoutExpired:
        return False, "", "ocr --version 超时"
    except OSError as exc:
        return False, "", str(exc)
    if ver_res.returncode != 0:
        detail = short_err(ver_res.stderr or ver_res.stdout or f"退出码 {ver_res.returncode}")
        return False, "", detail
    first_line = (ver_res.stdout or ver_res.stderr or "").strip().splitlines()
    return True, (first_line[0].strip() if first_line else ""), ""


def _npm_runtime_env(npm_bin: str, raw_env: dict[str, str]) -> dict[str, str]:
    runtime_dirs = [os.path.dirname(npm_bin)]
    node_bin = find_bin("node", raw_env)
    if node_bin:
        runtime_dirs.append(os.path.dirname(node_bin))
    return prepend_path(raw_env, runtime_dirs)


def check_local_environment() -> int:
    raw_env = dict(os.environ)
    cache_env = clean_git_env(raw_env, strip_config_overrides=False)
    ocr_base_env = clean_git_env(raw_env, strip_config_overrides=True)

    ocr_bin = find_bin("ocr", raw_env)
    if not ocr_bin:
        print(
            json.dumps(
                {
                    "ok": False,
                    "installed": False,
                    "tone": "warning",
                    "status": "本机尚未安装 ocr",
                    "detail": "未安装时会自动按 Aries 默认流程审查；可点右侧按钮直接安装，或用下方命令在终端安装",
                },
                ensure_ascii=False,
            )
        )
        return 0

    git_bin = find_bin("git", raw_env)
    if not git_bin:
        print(
            json.dumps(
                {
                    "ok": False,
                    "installed": True,
                    "tone": "warning",
                    "status": "本机未检测到 git",
                    "detail": "ocr 需要 git >= 2.41，请先安装 git",
                },
                ensure_ascii=False,
            )
        )
        return 0

    git_ok, git_ver = check_git_version(git_bin, cache_env)
    if not git_ok:
        print(
            json.dumps(
                {
                    "ok": False,
                    "installed": True,
                    "tone": "warning",
                    "status": f"git 版本过低（{git_ver}）",
                    "detail": "ocr 需要 git >= 2.41，请先升级 git",
                },
                ensure_ascii=False,
            )
        )
        return 0

    runtime_dirs = [os.path.dirname(ocr_bin), os.path.dirname(git_bin)]
    node_bin = find_bin("node", raw_env)
    if node_bin:
        runtime_dirs.append(os.path.dirname(node_bin))
    probe_env = prepend_path(ocr_base_env, runtime_dirs)

    probe_ok, version_label, probe_err = _probe_ocr_version(ocr_bin, probe_env)
    if not probe_ok:
        print(
            json.dumps(
                {
                    "ok": False,
                    "installed": True,
                    "tone": "warning",
                    "status": "已检测到 ocr，但无法正常启动",
                    "detail": f"执行 ocr --version 失败（{probe_err}）；请检查 Node.js 环境或点右侧垃圾桶移除后重装",
                },
                ensure_ascii=False,
            )
        )
        return 0
    ver_suffix = f"（{version_label}）" if version_label else ""
    if has_native_config(raw_env):
        print(
            json.dumps(
                {
                    "ok": True,
                    "installed": True,
                    "tone": "ready",
                    "status": f"已安装 ocr{ver_suffix} · 独立多轮审查已就绪",
                    "detail": "已检测到 ocr 独立模型配置；不想用时随时关掉上方开关，或点右侧垃圾桶移除",
                },
                ensure_ascii=False,
            )
        )
        return 0

    print(
        json.dumps(
            {
                "ok": True,
                "installed": True,
                "tone": "ready",
                "status": f"已安装 ocr{ver_suffix} · 已就绪（复用当前 Aries 模型）",
                "detail": "现在已可直接审查，ocr 会负责文件过滤与仓库规则分组；点右侧垃圾桶可移除",
            },
            ensure_ascii=False,
        )
    )
    return 0


def install_ocr() -> int:
    raw_env = dict(os.environ)
    npm_bin = find_bin("npm", raw_env)
    if not npm_bin:
        print(
            json.dumps(
                {
                    "ok": False,
                    "message": "未找到 npm，请先安装 Node.js（建议 >= 18）后再试，或手动在终端安装。",
                },
                ensure_ascii=False,
            )
        )
        return 1

    npm_env = _npm_runtime_env(npm_bin, raw_env)
    # When launched by aries-service (`ARIES_PLUGIN_DATA` is set), let the service's
    # process-group timeout own the deadline so expiration kills npm and all lifecycle children.
    npm_timeout = None if raw_env.get("ARIES_PLUGIN_DATA") else 170
    try:
        res = run_cmd([npm_bin, "install", "-g", "@alibaba-group/open-code-review"], env=npm_env, timeout=npm_timeout)
    except subprocess.TimeoutExpired:
        print(json.dumps({"ok": False, "message": "安装超时（超过 170 秒），请检查网络或手动在终端执行安装命令。"}, ensure_ascii=False))
        return 1
    except OSError as exc:
        print(json.dumps({"ok": False, "message": f"无法启动 npm：{exc}"}, ensure_ascii=False))
        return 1

    if res.returncode != 0:
        detail = short_err(res.stderr or res.stdout or f"npm 退出码 {res.returncode}")
        print(json.dumps({"ok": False, "message": f"安装失败：{detail}"}, ensure_ascii=False))
        return 1

    ocr_bin = find_bin("ocr", raw_env)
    if not ocr_bin:
        prefix_hint = ""
        try:
            prefix_res = run_cmd([npm_bin, "prefix", "-g"], env=npm_env, timeout=5)
            prefix = (prefix_res.stdout or "").strip()
            if prefix_res.returncode == 0 and prefix:
                prefix_hint = f"（请确认 {os.path.join(prefix, 'bin')} 已加入 PATH）"
        except (OSError, subprocess.TimeoutExpired):
            pass
        print(
            json.dumps(
                {
                    "ok": False,
                    "message": f"npm install 已完成，但当前环境尚未检测到 ocr 命令{prefix_hint}。",
                },
                ensure_ascii=False,
            )
        )
        return 1

    ocr_env = prepend_path(clean_git_env(raw_env, strip_config_overrides=True), [os.path.dirname(ocr_bin), os.path.dirname(npm_bin)])
    probe_ok, version_label, probe_err = _probe_ocr_version(ocr_bin, ocr_env)
    if not probe_ok:
        print(
            json.dumps(
                {
                    "ok": False,
                    "message": f"npm install 已完成，但 ocr 无法正常启动（{probe_err}）。",
                },
                ensure_ascii=False,
            )
        )
        return 1
    ver_suffix = f"（{version_label}）" if version_label else ""
    print(json.dumps({"ok": True, "message": f"已安装 ocr{ver_suffix}"}, ensure_ascii=False))
    return 0


def remove_ocr() -> int:
    raw_env = dict(os.environ)
    ocr_bin = find_bin("ocr", raw_env)
    if not ocr_bin:
        print(json.dumps({"ok": True, "message": "本机未检测到 ocr"}, ensure_ascii=False))
        return 0

    npm_bin = find_bin("npm", raw_env)
    if not npm_bin:
        print(
            json.dumps(
                {
                    "ok": False,
                    "message": f"未找到 npm，无法自动移除，请手动删除已安装的 ocr（{ocr_bin}）。",
                },
                ensure_ascii=False,
            )
        )
        return 1

    npm_env = _npm_runtime_env(npm_bin, raw_env)
    npm_timeout = None if raw_env.get("ARIES_PLUGIN_DATA") else 110
    try:
        res = run_cmd([npm_bin, "uninstall", "-g", "@alibaba-group/open-code-review"], env=npm_env, timeout=npm_timeout)
    except subprocess.TimeoutExpired:
        print(json.dumps({"ok": False, "message": "移除超时（超过 110 秒），请手动执行 npm uninstall -g @alibaba-group/open-code-review。"}, ensure_ascii=False))
        return 1
    except OSError as exc:
        print(json.dumps({"ok": False, "message": f"无法启动 npm：{exc}"}, ensure_ascii=False))
        return 1

    if res.returncode != 0:
        detail = short_err(res.stderr or res.stdout or f"npm 退出码 {res.returncode}")
        print(json.dumps({"ok": False, "message": f"移除失败：{detail}"}, ensure_ascii=False))
        return 1

    remaining = find_bin("ocr", raw_env)
    if remaining:
        print(
            json.dumps(
                {
                    "ok": False,
                    "message": f"已执行 npm uninstall -g，但本机仍检测到 ocr（{remaining}），可能由其他包管理器（如 pnpm / yarn）或不同 Node 版本安装，请手动移除。",
                },
                ensure_ascii=False,
            )
        )
        return 1

    print(json.dumps({"ok": True, "message": "已移除 ocr"}, ensure_ascii=False))
    return 0


def run(args: argparse.Namespace) -> int:
    if args.check:
        return check_local_environment()
    if args.install:
        return install_ocr()
    if args.remove:
        return remove_ocr()
    raw_env = dict(os.environ)
    cache_env = clean_git_env(raw_env, strip_config_overrides=False)
    ocr_base_env = clean_git_env(raw_env, strip_config_overrides=True)

    ocr_bin = find_bin("ocr", raw_env)
    if not ocr_bin:
        return emit_result(
            fallback("ocr_not_installed", "本机未检测到 ocr 命令，已退回默认 review 流程", INSTALL_HINT),
            args.output,
            save_private=args.save,
            pr=args.pr,
        )

    git_bin = find_bin("git", raw_env)
    if not git_bin:
        return emit_result(
            fallback("git_missing", "本机未检测到 git，无法运行 ocr，已退回默认 review 流程"),
            args.output,
            save_private=args.save,
            pr=args.pr,
        )

    git_ok, git_ver = check_git_version(git_bin, cache_env)
    if not git_ok:
        return emit_result(
            fallback(
                "git_too_old",
                f"本机 git 版本过低（{git_ver}），ocr 需要 git >= 2.41，已退回默认 review 流程",
                "升级 git 到 2.41 及以上版本，或在自动化设置中关闭 ocr 开关",
                git_version=git_ver,
            ),
            args.output,
            save_private=args.save,
            pr=args.pr,
        )

    gh_bin = find_bin("gh", raw_env)
    base = args.base
    head = args.head
    base_ref = ""
    trusted_base = args.pr_base
    background = sanitize_background(args.background)
    warnings: list[str] = []

    # Resolve missing commits AND always resolve the trusted PR target base independently
    # when --pr-base was omitted (so an incremental --base can never smuggle a PR rule).
    need_lookup = (not base) or (not head) or (not trusted_base)
    if need_lookup:
        if not gh_bin:
            if not base or not head:
                return emit_result(
                    fallback(
                        "gh_missing",
                        "未提供 --base/--head 且本机缺少 gh，无法解析 PR 提交，已退回默认 review 流程",
                    ),
                    args.output,
                    save_private=args.save,
                    pr=args.pr,
                )
            return emit_result(
                fallback(
                    "trusted_base_unavailable",
                    "未提供 --pr-base 且本机缺少 gh，无法独立验证 PR 目标分支基线，为防规则投毒已退回默认 review 流程",
                    "请传入 --pr-base <baseRefOid> 或确保本机已登录 gh",
                ),
                args.output,
                save_private=args.save,
                pr=args.pr,
            )
        try:
            meta = lookup_pr_metadata(gh_bin, args.repo, args.pr, raw_env)
        except (RuntimeError, subprocess.TimeoutExpired, OSError) as exc:
            return emit_result(
                fallback("pr_lookup_failed", f"查询 PR 目标基线与提交信息失败（{exc}），已退回默认 review 流程"),
                args.output,
                save_private=args.save,
                pr=args.pr,
            )
        base = base or meta["base"]
        head = head or meta["head"]
        base_ref = meta["base_ref"]
        trusted_base = trusted_base or meta["base"]
        if not background and meta["title"]:
            background = sanitize_background(meta["title"])

    local_root, local_remote_url = match_local_repo(git_bin, Path.cwd(), args.repo, cache_env)
    repo_dir, tmp_cache_root = resolve_cache_repo(args.repo, raw_env, warnings)
    lock_path = repo_dir.parent / f"{repo_dir.name}.lock"

    try:
        try:
            with repo_lock(lock_path):
                fetch_commits(
                    git_bin,
                    gh_bin,
                    repo_dir,
                    args.repo,
                    args.pr,
                    base,
                    head,
                    base_ref,
                    local_root,
                    local_remote_url,
                    cache_env,
                )
                if not commit_exists(git_bin, repo_dir, head, cache_env):
                    raise RuntimeError(f"unable to fetch PR head commit {head}")

                # Always ensure the trusted PR target base is fetched; never fall back to
                # extracting repository rules from an untrusted PR commit.
                if not fetch_single_commit(
                    git_bin,
                    gh_bin,
                    repo_dir,
                    args.repo,
                    args.pr,
                    trusted_base,
                    "trusted-base",
                    base_ref,
                    local_root,
                    local_remote_url,
                    cache_env,
                ):
                    return emit_result(
                        fallback(
                            "trusted_base_unavailable",
                            f"无法拉取 PR 目标分支基线 {trusted_base[:12]}，为防止加载 PR 自身规则已退回默认 review 流程",
                        ),
                        args.output,
                        save_private=args.save,
                        pr=args.pr,
                    )

                trusted_merge_base = merge_base_of(git_bin, repo_dir, trusted_base, head, cache_env)
                if trusted_merge_base is None:
                    raise RuntimeError(
                        f"unable to resolve merge-base for PR target {trusted_base[:12]}..{head[:12]}"
                    )

                if base != trusted_base:
                    # Incremental follow-up review: require previous reviewed commit to exist
                    # AND be an ancestor of the new head (catches force-push/rebase even when
                    # the obsolete commit is still cached and shares an ancestor with head).
                    if not commit_exists(git_bin, repo_dir, base, cache_env) or not is_ancestor(
                        git_bin, repo_dir, base, head, cache_env
                    ):
                        old_base = base
                        base = trusted_base
                        merge_base = trusted_merge_base
                        warnings.append(
                            f"指定的起始提交 {old_base[:12]} 不可达或不是当前 PR 提交的祖先（可能发生过强推或变基），"
                            f"已退回 PR 目标基线 {trusted_base[:12]} 重新比对"
                        )
                    else:
                        merge_base = base
                else:
                    merge_base = trusted_merge_base
        except (RuntimeError, subprocess.TimeoutExpired, OSError) as exc:
            return emit_result(
                fallback("git_fetch_failed", f"拉取 PR 代码到独立缓存仓失败（{exc}），已退回默认 review 流程"),
                args.output,
                save_private=args.save,
                pr=args.pr,
            )

        # Check policy/filter file modifications across the full PR (trusted_merge_base..head)
        # so edits made in earlier PR commits are still surfaced during incremental reviews.
        policy_changed = check_policy_file_changes(git_bin, repo_dir, trusted_merge_base, head, cache_env)
        if policy_changed:
            warnings.append(
                "PR 修改了 Git 过滤或 ocr 规则文件（"
                + ", ".join(policy_changed)
                + "），请务必人工核查这些文件的改动"
            )

        with tempfile.TemporaryDirectory(prefix="aries-ocr-run-") as run_tmp:
            tmp_dir = Path(run_tmp)
            base_rule_file = extract_base_rule_file(git_bin, repo_dir, trusted_base, tmp_dir, cache_env, warnings)

            runtime_dirs = [os.path.dirname(ocr_bin), os.path.dirname(git_bin)]
            node_bin = find_bin("node", raw_env)
            if node_bin:
                runtime_dirs.append(os.path.dirname(node_bin))
            ocr_env = prepend_path(ocr_base_env, runtime_dirs)

            use_native = args.mode == "native" or (args.mode == "auto" and has_native_config(raw_env))

            if use_native:
                try:
                    review_data, notes = run_native_ocr(
                        ocr_bin,
                        repo_dir,
                        base,
                        head,
                        base_rule_file,
                        background,
                        args.effort,
                        args.timeout,
                        tmp_dir,
                        ocr_env,
                    )
                    warnings.extend(notes)
                    payload: dict[str, Any] = {
                        "status": "ok",
                        "mode": "native",
                        "repo": args.repo,
                        "pr": int(args.pr),
                        "base": base,
                        "head": head,
                        "merge_base": merge_base,
                        "base_rule_applied": base_rule_file is not None,
                        "warnings": warnings,
                        "review": review_data,
                    }
                    return emit_result(payload, args.output, save_private=args.save, pr=args.pr)
                except (RuntimeError, subprocess.TimeoutExpired, OSError) as exc:
                    native_failed_err = str(exc)
                    if args.mode == "native":
                        return emit_result(
                            fallback(
                                "ocr_native_failed",
                                f"ocr review 执行失败（{native_failed_err}），已退回默认 review 流程",
                                "可运行 ocr llm test 检查模型配置，或关闭此自动化的 ocr 开关",
                                warnings=warnings,
                            ),
                            args.output,
                            save_private=args.save,
                            pr=args.pr,
                        )
                    warnings.append(f"ocr 完整引擎执行失败（{native_failed_err}），已自动降级为 delegate 模式")

            try:
                preview, rule_groups = run_delegate_ocr(
                    ocr_bin,
                    repo_dir,
                    base,
                    head,
                    base_rule_file,
                    background,
                    ocr_env,
                )
            except (RuntimeError, subprocess.TimeoutExpired, OSError) as exc:
                return emit_result(
                    fallback(
                        "ocr_delegate_failed",
                        f"ocr delegate 执行失败（{exc}），已退回默认 review 流程",
                        INSTALL_HINT,
                        warnings=warnings,
                    ),
                    args.output,
                    save_private=args.save,
                    pr=args.pr,
                )

            payload = {
                "status": "ok",
                "mode": "delegate",
                "repo": args.repo,
                "pr": int(args.pr),
                "base": base,
                "head": head,
                "merge_base": merge_base,
                "base_rule_applied": base_rule_file is not None,
                "warnings": warnings,
                "preview": preview,
                "rule_groups": rule_groups,
            }
            if not use_native and args.mode == "auto":
                payload["note"] = NATIVE_HINT
            return emit_result(payload, args.output, save_private=args.save, pr=args.pr)
    finally:
        if tmp_cache_root is not None:
            shutil.rmtree(tmp_cache_root, ignore_errors=True)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        return run(args)
    except Exception as exc:
        if args.check:
            print(
                json.dumps(
                    {
                        "ok": False,
                        "installed": False,
                        "tone": "warning",
                        "status": "ocr 环境检测异常",
                        "detail": short_err(str(exc)),
                    },
                    ensure_ascii=False,
                )
            )
            return 1
        if args.install or args.remove:
            print(
                json.dumps(
                    {
                        "ok": False,
                        "message": f"操作异常：{short_err(str(exc))}",
                    },
                    ensure_ascii=False,
                )
            )
            return 1
        print(
            json.dumps(
                fallback("unexpected_error", f"ocr 辅助脚本运行异常（{exc}），已退回默认 review 流程"),
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
