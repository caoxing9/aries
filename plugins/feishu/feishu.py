#!/usr/bin/env python3
"""飞书：Aries 的集成。借本机飞书官方的命令行工具 lark-cli 用你本人的飞书身份：
不用自己去开放平台建应用、填 App Secret，应用由 lark-cli 一键建好，凭据和令牌
留在它自己那里（系统钥匙串）。之后自动化的脚本和自动化里的 AI 可以通过它发消息：

    aries use feishu send --email someone@company.com --text "…"
    aries use feishu send --open-id ou_xxx --text "…"
    aries use feishu send --chat oc_xxx --text "…"
    aries use feishu send --me --text "…"
    aries use feishu find 名字            按名字在飞书里找同事：每行一个人的名字和 open_id

    feishu.py login    没有 lark-cli 就装上，建好应用，用你的飞书账号授权（插件页里点「授权」）
    feishu.py status   授权的是谁、还缺哪些权限；还没有登录就失败

终端里已经用 lark-cli 登录过的，这里直接用那份登录；以前在设置里填过飞书应用的，接着用那个应用
（它的权限批过就不用再批）。只用 Python 标准库。
"""

import glob
import hashlib
import io
import json
import os
import platform
import re
import subprocess
import sys
import tarfile
import threading
import time
import urllib.parse
import urllib.request

# 发消息、找人要的用户身份权限；授权时只要这几项。
SCOPES = ["im:message", "im:message.send_as_user", "contact:user:search"]
PACKAGE = "@larksuite/cli"
# 以前（0.2.0）你自己填过飞书应用的：那个应用绑在 lark-cli 的这个 profile 上，插件只用它，
# 不动你终端里默认的那份配置。
PROFILE = "aries"
# 别让 lark-cli 在输出里夹「有新版本」「技能落后了」的提示。
QUIET = {"LARKSUITE_CLI_NO_UPDATE_NOTIFIER": "1", "LARKSUITE_CLI_NO_SKILLS_NOTIFIER": "1"}
DATA = os.environ.get("ARIES_PLUGIN_DATA") or os.path.expanduser("~/.aries-feishu")
# 版本号和下载的地方：国内镜像在前（飞书的用户多在国内），GitHub 兜底。
LATEST = (os.environ.get("FEISHU_CLI_LATEST") or
          "https://registry.npmmirror.com/@larksuite/cli/latest https://registry.npmjs.org/@larksuite/cli/latest").split()
RELEASES = (os.environ.get("FEISHU_CLI_RELEASES") or
            "https://registry.npmmirror.com/-/binary/lark-cli https://github.com/larksuite/cli/releases/download").split()
LAPSED = "飞书登录已失效，需要重新授权：到 Aries 的「集成」页里点「用飞书账号授权」"
# Aries 给「授权」一共 900 秒（新用户要下载、在浏览器里建应用、再同意授权）：
# 赶在它之前收尾，说清楚再点一次就能接着来，而不是被掐掉。
DEADLINE = time.monotonic() + int(os.environ.get("FEISHU_SETUP_SECONDS") or 885)


class Fail(Exception):
    code = 1


class TryLater(Fail):
    code = 75


class SignedOut(Fail):
    code = 77


# ---------------------------------------------------------------- 找到 lark-cli


def search_path():
    """Aries 的服务不一定带着你终端里的 PATH：常见的安装位置也看一遍。"""
    if os.environ.get("ARIES_FEISHU_PATH") is not None:
        # 测试用：只在这些地方找。
        return [d for d in os.environ["ARIES_FEISHU_PATH"].split(os.pathsep) if d]
    home = os.path.expanduser("~")
    dirs = [d for d in os.environ.get("PATH", "").split(os.pathsep) if d]
    dirs += ["/opt/homebrew/bin", "/usr/local/bin", home + "/.npm-global/bin", home + "/.local/bin", home + "/.volta/bin",
             home + "/Library/pnpm", home + "/.bun/bin"]
    # nvm 装的 Node：新版本在前。
    dirs += sorted(glob.glob(home + "/.nvm/versions/node/*/bin"), reverse=True)
    seen = []
    for d in dirs:
        if d not in seen:
            seen.append(d)
    return seen


def locate(name):
    for d in search_path():
        candidate = os.path.join(d, name)
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def lark_cli():
    """lark-cli 的可执行文件；没有就是 None。

    npm 装的 lark-cli 是一段要 node 的脚本，真正的程序在包里的 bin/ 下：直接用那个，
    服务的 PATH 里没有 node 也能跑。"""
    found = os.environ.get("FEISHU_LARK_CLI") or locate("lark-cli")
    if not found and os.access(own_copy(), os.X_OK):
        return own_copy()
    if not found or not os.path.exists(found):
        return None
    real = os.path.realpath(found)
    native = os.path.join(os.path.dirname(real), os.pardir, "bin", "lark-cli")
    if os.path.basename(real) == "run.js" and os.path.isfile(native) and os.access(native, os.X_OK):
        return os.path.normpath(native)
    return found


def environment(program):
    env = dict(os.environ, **QUIET)
    # 用的是 npm 的那段脚本时，node 一般就在它旁边。
    env["PATH"] = os.pathsep.join([os.path.dirname(program), env.get("PATH") or "/usr/bin:/bin"])
    return env


def own_copy():
    """装到这个集成自己数据目录里的那份 lark-cli。"""
    return os.path.join(DATA, "bin", "lark-cli")


def fetch(url, limit=64 << 20):
    request = urllib.request.Request(url, headers={"User-Agent": "aries-feishu"})
    with urllib.request.urlopen(request, timeout=60) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise OSError("太大了")
    return data


def first(urls, what):
    """按顺序试这几个地址，回第一个拿得到的。"""
    reasons = []
    for url in urls:
        try:
            return fetch(url)
        except (OSError, ValueError) as error:
            reasons.append("%s（%s）" % (urllib.parse.urlparse(url).netloc or url, getattr(error, "reason", error)))
    raise Fail("下载不了%s：%s" % (what, "；".join(reasons)))


def install():
    """把飞书官方的 lark-cli 装进这个集成自己的目录：不要 Node、不要 npm，也不动全局。

    版本号问 npm 的登记处，程序和校验文件先从国内镜像拿、不行再去 GitHub，
    SHA-256 对得上才留下。"""
    system = {"darwin": "darwin", "linux": "linux"}.get(sys.platform)
    machine = {"arm64": "arm64", "aarch64": "arm64", "x86_64": "amd64", "amd64": "amd64"}.get(platform.machine().lower())
    if not system or not machine:
        raise Fail("飞书 CLI 没有给这台电脑（%s %s）的版本：在终端运行 npm install -g %s 再回来授权"
                   % (sys.platform, platform.machine(), PACKAGE))
    print("这台电脑上还没有飞书 CLI（lark-cli），正在下载…", flush=True)
    try:
        version = json.loads(first(LATEST, "飞书 CLI 的版本号"))["version"]
    except (ValueError, KeyError, TypeError):
        raise Fail("读不懂飞书 CLI 的版本号")
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise Fail("飞书 CLI 的版本号不对：%s" % version[:40])
    name = "lark-cli-%s-%s-%s.tar.gz" % (version, system, machine)
    sums = first(["%s/v%s/checksums.txt" % (base, version) for base in RELEASES], "飞书 CLI 的校验文件").decode("utf-8", "replace")
    expected = next((line.split()[0].lower() for line in sums.splitlines() if line.split()[1:] == [name]), "")
    if not re.fullmatch(r"[0-9a-f]{64}", expected):
        raise Fail("飞书 CLI 的校验文件里没有 %s" % name)
    archive = first(["%s/v%s/%s" % (base, version, name) for base in RELEASES], "飞书 CLI")
    if hashlib.sha256(archive).hexdigest() != expected:
        raise Fail("下载的飞书 CLI 和官方的校验值对不上，没有安装")
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as bundle:
        member = next((m for m in bundle.getmembers() if m.isfile() and m.name.lstrip("./") == "lark-cli"), None)
        if member is None:
            raise Fail("下载的飞书 CLI 里没有 lark-cli")
        program = bundle.extractfile(member).read()
    target = own_copy()
    os.makedirs(os.path.dirname(target), mode=0o700, exist_ok=True)
    temporary = target + ".tmp"
    with open(temporary, "wb") as file:
        file.write(program)
    os.chmod(temporary, 0o755)
    try:
        works = subprocess.run([temporary, "--version"], env=environment(temporary), capture_output=True, text=True, timeout=30)
    except OSError as error:
        works = None
        reason = str(error)
    if works is None or works.returncode != 0:
        os.remove(temporary)
        raise Fail("下载的飞书 CLI 在这台电脑上跑不起来：%s" % (reason if works is None else (works.stderr or works.stdout).strip()[-200:]))
    os.replace(temporary, target)
    print("装好了飞书 CLI %s" % version, flush=True)
    return target


def earlier_app():
    """以前（0.2.0）你自己填的飞书应用：(App ID, App Secret)，没有就是 None。

    它申请过的权限可能已经让企业管理员批过了：接着用它，别再建一个新的、从头再批一遍。"""
    try:
        with open(os.path.join(DATA, "params.json")) as file:
            values = json.load(file)
    except (OSError, ValueError):
        return None
    if not isinstance(values, dict):
        return None
    app, secret = values.get("app_id"), values.get("app_secret")
    if isinstance(app, str) and isinstance(secret, str) and app.strip().startswith("cli_") and secret.strip():
        return app.strip(), secret.strip()
    return None


def bound():
    """记下已经把以前的应用绑到 PROFILE 上了：之后设置里不再有 App Secret 也照样用它。"""
    return os.path.join(DATA, "profile")


def profile():
    """给 lark-cli 的 --profile；用默认那份时是空的。"""
    return ["--profile", PROFILE] if earlier_app() or os.path.exists(bound()) else []


def need_cli():
    program = lark_cli()
    if not program:
        raise Fail("还没有飞书 CLI（lark-cli）：在 Aries 的「集成」页里点「用飞书账号授权」，会先自动装好")
    return program


# ---------------------------------------------------------------- 调 lark-cli


def envelope(text):
    """lark-cli 的回答：一个 JSON 对象（成功在 stdout，失败在 stderr）；读不出来就是 None。"""
    text = (text or "").strip()
    start = text.find("{")
    while start != -1:
        try:
            value, _ = json.JSONDecoder().raw_decode(text[start:])
            if isinstance(value, dict):
                return value
        except ValueError:
            pass
        start = text.find("{", start + 1)
    return None


def run(args, data=None):
    program = need_cli()
    try:
        done = subprocess.run([program, *profile(), *args], env=environment(program), input=data, capture_output=True, text=True, timeout=60)
    except subprocess.TimeoutExpired:
        raise Fail("飞书 CLI 一分钟没有回答")
    return done


def failure(done, what):
    """把 lark-cli 说的失败原因翻成一句话。"""
    answer = envelope(done.stderr) or envelope(done.stdout) or {}
    error = answer.get("error") if isinstance(answer.get("error"), dict) else {}
    missing = error.get("missing_scopes") or []
    if error.get("subtype") == "missing_scope" or missing or error.get("code") in (99991679, 99991672):
        return Fail("飞书 CLI 的授权里还没有%s所需的权限%s：到 Aries 的「集成」页里重新点「用飞书账号授权」"
                    "（要企业管理员批准的，批准后再点）"
                    % (what, "（%s）" % "、".join(missing) if missing else ""))
    if error.get("type") in ("authentication", "config") or error.get("subtype") in ("not_logged_in", "token_missing"):
        return Fail("飞书 CLI 还没有登录或登录过期了：到 Aries 的「集成」页里点「用飞书账号授权」（%s）"
                    % (error.get("message") or "").strip())
    if error:
        code = error.get("code")
        return Fail("飞书%s：%s%s" % (what, "%s " % code if code else "", error.get("message") or error.get("subtype") or ""))
    tail = "\n".join((done.stderr or done.stdout or "").strip().splitlines()[-3:])
    return Fail("飞书%s没有成功：%s" % (what, tail or "lark-cli 退出码 %d" % done.returncode))


def auth_status():
    """lark-cli auth status 的结果；还没有建应用（没配置）时是 None。"""
    done = run(["auth", "status", "--json"])
    if done.returncode != 0:
        return None
    status = envelope(done.stdout)
    if not status or not status.get("appId"):
        return None
    return status


def recorded_user(status):
    return ((status or {}).get("identities") or {}).get("user") or {}


def login_lapsed(status):
    user = recorded_user(status)
    return bool(user.get("openId")) and not user.get("available")


def login_needs_refresh(status):
    user = recorded_user(status)
    return "needs_refresh" in (user.get("status"), user.get("tokenStatus"))


def mac_is_only_half_awake():
    pmset = os.environ.get("FEISHU_PMSET") or "/usr/bin/pmset"
    if not os.path.exists(pmset):
        return False
    try:
        said = subprocess.run([pmset, "-g", "systemstate"], capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.TimeoutExpired):
        return False
    capabilities = re.search(r"System Capabilities are:(.*)", said)
    return bool(capabilities) and "Graphics" not in capabilities.group(1).split()


def ready_user():
    status = auth_status()
    user = me(status or {})
    if not user:
        raise SignedOut(LAPSED) if login_lapsed(status) else Fail("飞书 CLI 还没有登录：到 Aries 的「集成」页里点「用飞书账号授权」")
    if login_needs_refresh(status) and mac_is_only_half_awake():
        raise TryLater("电脑还在睡眠中，这时刷新飞书登录可能会让它失效：等电脑醒来再试")
    return user


def run_as_me(args, what, data=None):
    done = run(args, data)
    if done.returncode == 0:
        return done
    if login_lapsed(auth_status()):
        raise SignedOut(LAPSED)
    raise failure(done, what)


def me(status=None):
    """授权的用户：{"name", "open_id", "scopes"}；还没有用户身份就是 None。"""
    status = status if status is not None else auth_status()
    user = recorded_user(status)
    if not user.get("available") or not user.get("openId"):
        return None
    return {"name": user.get("userName") or user["openId"], "open_id": user["openId"], "scopes": (user.get("scope") or "").split()}


# ---------------------------------------------------------------- login


def opener():
    return os.environ.get("FEISHU_OPEN") or "open"


def through_browser(program, args, title, plain=False):
    """跑一条要人在浏览器里点同意的 lark-cli 命令：拿到它给的链接就打开，等它自己结束。

    链接在它输出的 JSON 里；plain 时（config init 只打印文字）取第一个 https 链接。"""
    process = subprocess.Popen([program, *profile(), *args], env=environment(program), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               stdin=subprocess.DEVNULL, text=True)
    lines, opened = [], []
    lock = threading.Lock()

    def link(line):
        answer = envelope(line) if line.lstrip().startswith("{") else None
        if answer:
            return answer.get("verification_uri_complete") or answer.get("verification_url") or answer.get("verification_uri")
        found = re.search(r"https://\S+", line) if plain else None
        return found.group(0) if found else None

    def read(stream):
        for line in stream:
            with lock:
                lines.append(line.rstrip("\n"))
                address = None if opened else link(line)
                if address:
                    opened.append(address)
            if address:
                print("%s：\n%s" % (title, address), flush=True)
                subprocess.call([opener(), address], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    readers = [threading.Thread(target=read, args=(stream,), daemon=True) for stream in (process.stdout, process.stderr)]
    for reader in readers:
        reader.start()
    try:
        process.wait(timeout=max(DEADLINE - time.monotonic(), 1))
    except subprocess.TimeoutExpired:
        process.kill()
        hint = "；页面说要申请权限的，提交申请、等企业管理员批准后再点" if "授权" in title else ""
        raise Fail("没等到你在浏览器里完成%s：再点一次「用飞书账号授权」接着来%s" % (title.replace("在浏览器里", ""), hint))
    for reader in readers:
        reader.join(timeout=5)
    if process.returncode != 0:
        # 失败的原因在最后一个带 error 的 JSON 里（authorization_failed，或错误信封）。
        reason = None
        for line in reversed(lines):
            answer = envelope(line) if line.lstrip().startswith("{") else None
            if answer and answer.get("error"):
                error = answer["error"]
                reason = error.get("message") or error.get("subtype") if isinstance(error, dict) else error
                break
        said = [line for line in lines if line.strip() and not line.lstrip().startswith("{")]
        reason = reason or " ".join(said[-2:]) or "lark-cli 退出码 %d" % process.returncode
        raise Fail("%s没有完成：%s" % (title.replace("在浏览器里", ""), " ".join(str(reason).split())))


def login(args):
    brand = (os.environ.get("ARIES_PARAM_DOMAIN") or "feishu").strip() or "feishu"
    rest = list(args)
    while rest:
        flag = rest.pop(0)
        if flag == "--lark":
            brand = "lark"
        else:
            raise Fail("用法：login [--lark]")
    program = lark_cli() or install()
    earlier = earlier_app()
    if earlier and auth_status() is None:
        # 以前填过的应用：绑到插件自己的 profile 上，App Secret 从 stdin 给，不出现在进程列表里。
        done = subprocess.run([program, "profile", "add", "--name", PROFILE, "--app-id", earlier[0], "--app-secret-stdin",
                               "--brand", "lark" if brand == "lark" else "feishu", "--lang", "zh"],
                              env=environment(program), input=earlier[1], capture_output=True, text=True, timeout=60)
        if done.returncode != 0:
            raise failure(done, "接上你以前的应用 %s " % earlier[0])
        os.makedirs(DATA, mode=0o700, exist_ok=True)
        with open(bound(), "w") as file:
            file.write(PROFILE + "\n")
        print("接着用你以前的飞书应用 %s，不另建" % earlier[0], flush=True)
    if auth_status() is None:
        # 第一次：让 lark-cli 一键建一个飞书应用，凭据它自己存进钥匙串。
        through_browser(program, ["config", "init", "--new", "--brand", "lark" if brand == "lark" else "feishu", "--lang", "zh"],
                        "在浏览器里创建飞书应用", plain=True)
    user = me()
    if user and not missing(user):
        # 终端里已经用 lark-cli 登录过、权限也齐：直接用那份，不再开浏览器。
        print("已授权：%s" % user["name"])
        return
    through_browser(program, ["auth", "login", "--scope", " ".join(SCOPES), "--json"], "在浏览器里同意授权")
    user = me()
    if not user:
        raise Fail("授权好像没有完成：在终端运行 lark-cli auth status 看看")
    print("已授权：%s" % user["name"])


# ---------------------------------------------------------------- send


def send(args):
    """给一个人或一个群发一条文字消息，以你的身份。"""
    rest = list(args)
    to, text, msg_uuid = None, None, None
    kinds = {"--email": "email", "--open-id": "open_id", "--chat": "chat_id"}
    usage = "用法：send (--email 邮箱 | --open-id ID | --chat 群ID | --me) --text 文字 [--uuid 幂等键]"
    while rest:
        flag = rest.pop(0)
        if flag == "--me":
            to = ("open_id", None)
        elif flag in kinds and rest:
            to = (kinds[flag], rest.pop(0).strip())
        elif flag == "--text" and rest:
            text = rest.pop(0)
        elif flag == "--uuid" and rest:
            msg_uuid = rest.pop(0).strip()
        else:
            raise Fail(usage)
    if not to or to[1] == "" or not (text or "").strip():
        raise Fail(usage)
    if msg_uuid is not None and (not msg_uuid or len(msg_uuid) > 50):
        raise Fail("幂等键 uuid 须为 1–50 位字符")
    user = ready_user()
    if to[1] is None:
        # 你自己：lark-cli 里授权的那个人。
        to = ("open_id", user["open_id"])
    # 直接调消息接口：按邮箱发也行，飞书不认的人回 230001，和以前一样。
    body = {"receive_id": to[1], "msg_type": "text", "content": json.dumps({"text": text}, ensure_ascii=False)}
    if msg_uuid:
        body["uuid"] = msg_uuid
    run_as_me(["api", "POST", "/open-apis/im/v1/messages", "--as", "user",
               "--params", json.dumps({"receive_id_type": to[0]}), "--data", "-"],
              " /open-apis/im/v1/messages", json.dumps(body, ensure_ascii=False))
    print("已发送")


# ---------------------------------------------------------------- find


def find(args):
    """按名字找同事，以你的身份：你在飞书里搜得到谁，这里就找得到谁。"""
    query = " ".join(args).strip()
    if not query:
        raise Fail("用法：find 名字")
    ready_user()
    done = run_as_me(["contact", "+search-user", "--query", query[:50], "--as", "user", "--format", "json"], "找人")
    answer = envelope(done.stdout) or {}
    users = [user for user in (answer.get("data") or {}).get("users") or [] if user.get("open_id")]
    if not users:
        print("飞书里没有找到「%s」" % query, file=sys.stderr)
    for user in users:
        print(json.dumps({"name": user.get("localized_name") or user.get("name"), "open_id": user["open_id"]}, ensure_ascii=False))


def missing(user):
    """授权里还缺的权限；读不出权限（老版本 lark-cli 不说）就当不缺。"""
    return [scope for scope in SCOPES if scope not in user["scopes"]] if user["scopes"] else []


def status(_args):
    """本机 lark-cli 里有你的登录就算连上了：缺的权限写在这一行里，不让整个集成卡在「需要授权」。"""
    need_cli()
    current = auth_status()
    user = me(current or {})
    if not user:
        raise SignedOut("登录已失效，需要重新授权") if login_lapsed(current) else Fail("还没有授权")
    lacking = missing(user)
    if lacking == ["im:message.send_as_user"]:
        print("已授权：%s（能找人；以本人身份发消息要企业管理员批准，批准后点「重新授权」）" % user["name"])
    elif lacking:
        print("已授权：%s（还缺 %s：点「重新授权」补上，要企业管理员批准的，批准后再点）" % (user["name"], "、".join(lacking)))
    else:
        print("已授权：%s" % user["name"])


def main(argv):
    commands = {"login": login, "status": status, "send": send, "find": find}
    if len(argv) < 2 or argv[1] not in commands:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    try:
        commands[argv[1]](argv[2:])
    except Fail as error:
        print(str(error), file=sys.stderr)
        return error.code
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
