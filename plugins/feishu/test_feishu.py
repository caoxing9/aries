#!/usr/bin/env python3
"""feishu.py 对着一个假的 lark-cli 跑：python3 test_feishu.py

核对的是脚本交给 lark-cli 的命令，不是飞书本身。
"""

import json
import os
import subprocess
import sys
import tempfile
import textwrap
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCOPES = "im:message im:message.send_as_user contact:user:search"

# 假的 lark-cli：状态在 $FAKE_STATE 里（建没建应用、谁登录了、有哪些权限），
# 每次调用记一行到 $FAKE_LOG（命令行和 stdin）。
FAKE = textwrap.dedent(
    r'''
    #!%s
    import json, os, sys
    args = sys.argv[1:]
    profile = None
    if args[:1] == ["--profile"]:
        profile, args = args[1], args[2:]
    data = sys.stdin.read() if "-" in args or "--app-secret-stdin" in args else ""
    with open(os.environ["FAKE_LOG"], "a") as log:
        log.write(json.dumps({"program": sys.argv[0], "profile": profile, "args": args, "stdin": data}, ensure_ascii=False) + "\n")
    # 每个 profile 一份状态；默认的那份就是 $FAKE_STATE。
    path = os.environ["FAKE_STATE"] + ("." + profile if profile else "")
    state = json.load(open(path)) if os.path.exists(path) else {}
    def save():
        json.dump(state, open(path, "w"))
    def fail(error, code=1):
        sys.stderr.write(json.dumps({"ok": False, "identity": "user", "error": error}) + "\n")
        sys.exit(code)
    def ok(data):
        print(json.dumps({"ok": True, "identity": "user", "data": data}, ensure_ascii=False))
    def flag(name):
        return args[args.index(name) + 1]
    user = state.get("user")
    if args == ["--version"]:
        print("lark-cli version 9.9.9")
    elif args[:2] == ["auth", "status"]:
        if not state.get("configured"):
            fail({"type": "config", "message": "not configured"}, 2)
        login = state.get("login", "ready")
        identity = {"status": login, "available": login != "missing", "openId": user["open_id"], "userName": user["name"],
                    "scope": user["scope"]} if user else {"status": "missing", "available": False}
        print(json.dumps({"appId": "cli_auto", "brand": "feishu", "identities": {"bot": {"available": True}, "user": identity}}))
    elif args[:2] == ["profile", "add"]:
        target = os.environ["FAKE_STATE"] + "." + flag("--name")
        json.dump({"configured": True, "app_id": flag("--app-id")}, open(target, "w"))
        print(json.dumps({"ok": True}))
    elif args[:2] == ["config", "init"]:
        if os.environ.get("FAKE_HANG"):
            sys.stderr.write("  https://open.feishu.cn/page/cli?code=slow\n")
            sys.stderr.flush()
            import time; time.sleep(30)
        sys.stderr.write("扫码或打开链接创建应用：\n  https://open.feishu.cn/page/cli?code=new-app\n等待中…\n")
        state["configured"] = True
        save()
        print(json.dumps({"appId": "cli_auto", "appSecret": "****", "brand": flag("--brand")}))
    elif args[:2] == ["auth", "login"]:
        sys.stderr.write("[lark-cli] see https://example.com/docs\n")
        print(json.dumps({"event": "device_authorization", "verification_uri_complete": "https://accounts.feishu.cn/device?code=u1"}))
        sys.stdout.flush()
        if os.environ.get("FAKE_DENY"):
            print(json.dumps({"event": "authorization_failed", "error": "用户拒绝了授权"}))
            sys.exit(3)
        state["user"] = {"open_id": "ou_me", "name": "阿达", "scope": flag("--scope")}
        state.pop("login", None)
        save()
    elif args[:3] == ["api", "POST", "/open-apis/im/v1/messages"]:
        if not user:
            fail({"type": "authentication", "subtype": "token_missing", "message": "need login"})
        if os.environ.get("FAKE_REFRESH_LOST"):
            state["login"] = "missing"
            save()
            fail({"type": "network", "message": "token refresh request failed: EOF"}, 4)
        body = json.loads(data)
        if body["receive_id"] == "nobody@x.com":
            fail({"type": "api", "code": 230001, "message": "invalid receive_id"})
        ok({"message_id": "om_new"})
    elif args[:2] == ["contact", "+search-user"]:
        query = flag("--query")
        if query == "未授权":
            fail({"type": "authorization", "subtype": "missing_scope", "code": 99991679, "message": "scope",
                  "missing_scopes": ["contact:user:search"]})
        people = [{"localized_name": "吴诺 Uno", "open_id": "ou_uno"}, {"localized_name": "外人", "open_id": ""}] if query == "uno" else []
        ok({"users": people, "has_more": False})
    else:
        fail({"type": "validation", "message": "unknown command %%s" %% args})
    '''
    % sys.executable
).lstrip()


def executable(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as file:
        file.write(text)
    os.chmod(path, 0o755)


class Plugin(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp()
        self.bin = os.path.join(self.work, "bin")
        os.makedirs(self.bin)
        self.log = os.path.join(self.work, "log")
        self.opened = os.path.join(self.work, "opened")
        self.state = os.path.join(self.work, "state.json")
        executable(os.path.join(self.work, "open"), '#!/bin/sh\nprintf "%%s\\n" "$1" >>"%s"\n' % self.opened)
        self.env = dict(os.environ, ARIES_FEISHU_PATH=self.bin, ARIES_PLUGIN_DATA=os.path.join(self.work, "data"), FAKE_LOG=self.log, FAKE_STATE=self.state,
                        FEISHU_OPEN=os.path.join(self.work, "open"), PATH="/usr/bin:/bin")
        self.env.pop("FEISHU_LARK_CLI", None)
        self.mac_capable_of("CPU Graphics Audio Network")

    def with_cli(self):
        executable(os.path.join(self.bin, "lark-cli"), FAKE)

    def with_release(self, tamper=False, version="9.9.9"):
        """一份假的发布：npm 登记处说最新是 9.9.9，镜像不通，GitHub 上有包和校验文件。"""
        import hashlib, io, platform, tarfile
        machine = {"arm64": "arm64", "aarch64": "arm64"}.get(platform.machine().lower(), "amd64")
        name = "lark-cli-%s-%s-%s.tar.gz" % (version, "darwin" if sys.platform == "darwin" else "linux", machine)
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w:gz") as bundle:
            for member, text in (("README.md", "hi"), ("lark-cli", FAKE)):
                data = text.encode("utf-8")
                info = tarfile.TarInfo(member)
                info.size, info.mode = len(data), 0o755
                bundle.addfile(info, io.BytesIO(data))
        archive = buffer.getvalue()
        github = os.path.join(self.work, "github", "v" + version)
        os.makedirs(github)
        with open(os.path.join(github, name), "wb") as file:
            file.write(archive + (b"x" if tamper else b""))
        with open(os.path.join(github, "checksums.txt"), "w") as file:
            file.write("%s  %s\n%s  other.tar.gz\n" % (hashlib.sha256(archive).hexdigest(), name, "0" * 64))
        latest = os.path.join(self.work, "latest.json")
        with open(latest, "w") as file:
            json.dump({"name": "@larksuite/cli", "version": version}, file)
        self.env["FEISHU_CLI_LATEST"] = "file://%s/nowhere.json file://%s" % (self.work, latest)
        self.env["FEISHU_CLI_RELEASES"] = "file://%s/mirror file://%s/github" % (self.work, self.work)

    def sign_in(self, scope=SCOPES, login="ready"):
        with open(self.state, "w") as file:
            json.dump({"configured": True, "login": login, "user": {"open_id": "ou_me", "name": "阿达", "scope": scope}}, file)

    def mac_capable_of(self, capabilities):
        executable(os.path.join(self.work, "pmset"),
                   "#!/bin/sh\necho 'Current System Capabilities are: %s '\necho 'Current Power State: 4'\n" % capabilities)
        self.env["FEISHU_PMSET"] = os.path.join(self.work, "pmset")

    def messages_sent(self):
        return [call for call in self.calls() if call["args"][:2] == ["api", "POST"]]

    def run_plugin(self, *args, **env):
        result = subprocess.run([sys.executable, os.path.join(HERE, "feishu.py"), *args], env=dict(self.env, **env),
                                capture_output=True, text=True, timeout=30)
        return result.returncode, result.stdout, result.stderr

    def calls(self):
        if not os.path.exists(self.log):
            return []
        with open(self.log) as file:
            return [json.loads(line) for line in file]

    def opened_links(self):
        if not os.path.exists(self.opened):
            return []
        with open(self.opened) as file:
            return file.read().split()

    def test_status_says_who_or_fails(self):
        code, _, err = self.run_plugin("status")
        self.assertEqual(code, 1)
        self.assertIn("lark-cli", err)
        self.with_cli()
        self.assertEqual(self.run_plugin("status")[0], 1)
        self.sign_in()
        self.assertEqual(self.run_plugin("status")[:2], (0, "已授权：阿达\n"))
        # 终端里登录过、只差管理员还没批的「以本人身份发消息」：算连上了，这一行说还差什么。
        self.sign_in(scope="im:message contact:user:search")
        code, out, _ = self.run_plugin("status")
        self.assertEqual(code, 0)
        self.assertTrue(out.startswith("已授权：阿达（能找人；以本人身份发消息要企业管理员批准"), out)
        # 别的也缺：一一列出。
        self.sign_in(scope="calendar:calendar:read")
        code, out, _ = self.run_plugin("status")
        self.assertEqual(code, 0)
        self.assertIn("im:message、im:message.send_as_user、contact:user:search", out)

    def test_login_installs_creates_the_app_and_signs_in(self):
        # 新用户：没有 lark-cli、没有 Node，也没建过应用。
        self.with_release()
        code, out, err = self.run_plugin("login")
        self.assertEqual(code, 0, err)
        self.assertIn("装好了飞书 CLI 9.9.9", out)
        self.assertTrue(out.endswith("已授权：阿达\n"), out)
        # 装进了集成自己的目录，之后的命令都用它。
        own = os.path.join(self.work, "data", "bin", "lark-cli")
        self.assertTrue(os.access(own, os.X_OK))
        calls = self.calls()
        # 装之前先用临时文件跑一次 --version，确认在这台电脑上跑得起来。
        self.assertEqual((calls[0]["program"], calls[0]["args"]), (own + ".tmp", ["--version"]))
        self.assertTrue(all(call["program"] == own for call in calls[1:]))
        # 两次都把 lark-cli 给的链接在浏览器里打开了，别的链接不开。
        self.assertEqual(self.opened_links(), ["https://open.feishu.cn/page/cli?code=new-app", "https://accounts.feishu.cn/device?code=u1"])
        commands = [call["args"] for call in calls]
        self.assertIn(["config", "init", "--new", "--brand", "feishu", "--lang", "zh"], commands)
        self.assertIn(["auth", "login", "--scope", SCOPES, "--json"], commands)
        self.assertEqual(self.run_plugin("status")[:2], (0, "已授权：阿达\n"))
        # 再点一次：不再下载。
        code, out, _ = self.run_plugin("login")
        self.assertEqual(code, 0)
        self.assertNotIn("下载", out)

    def test_login_keeps_nothing_that_does_not_check_out(self):
        self.with_release(tamper=True)
        code, _, err = self.run_plugin("login")
        self.assertEqual(code, 1)
        self.assertIn("校验值对不上", err)
        self.assertFalse(os.path.exists(os.path.join(self.work, "data", "bin", "lark-cli")))
        # 哪儿都下载不到：说清是哪里不通，一行。
        self.env["FEISHU_CLI_LATEST"] = "file://%s/nowhere.json" % self.work
        code, _, err = self.run_plugin("login")
        self.assertEqual((code, len(err.strip().splitlines())), (1, 1))
        self.assertIn("下载不了飞书 CLI 的版本号", err)

    def test_login_gives_up_in_time_and_says_to_click_again(self):
        self.with_cli()
        code, _, err = self.run_plugin("login", FAKE_HANG="1", FEISHU_SETUP_SECONDS="2")
        self.assertEqual(code, 1)
        self.assertIn("再点一次", err)

    def test_login_npm_installed_cli_runs_without_node(self):
        # npm 装的：bin/lark-cli 链到包里要 node 的 scripts/run.js，真正的程序在包里的 bin/。
        package = os.path.join(self.work, "lib", "node_modules", "@larksuite", "cli")
        executable(os.path.join(package, "scripts", "run.js"), "#!/bin/sh\necho needs node >&2\nexit 7\n")
        executable(os.path.join(package, "bin", "lark-cli"), FAKE)
        os.symlink(os.path.join(package, "scripts", "run.js"), os.path.join(self.bin, "lark-cli"))
        code, out, err = self.run_plugin("login")
        self.assertEqual(code, 0, err)
        self.assertTrue(all(os.path.realpath(call["program"]) == os.path.realpath(os.path.join(package, "bin", "lark-cli")) for call in self.calls()))

    def test_login_reuses_the_app_lark_cli_already_has(self):
        self.with_cli()
        self.sign_in(scope="calendar:calendar:read")
        code, out, err = self.run_plugin("login")
        self.assertEqual((code, out.splitlines()[-1]), (0, "已授权：阿达"), err)
        self.assertFalse(any(call["args"][:2] == ["config", "init"] for call in self.calls()))
        self.assertEqual(self.opened_links(), ["https://accounts.feishu.cn/device?code=u1"])

    def test_login_uses_a_terminal_login_that_already_has_everything(self):
        self.with_cli()
        self.sign_in()
        code, out, err = self.run_plugin("login")
        self.assertEqual((code, out), (0, "已授权：阿达\n"), err)
        self.assertFalse(any(call["args"][:2] == ["auth", "login"] for call in self.calls()))
        self.assertEqual(self.opened_links(), [])

    def test_login_keeps_using_the_app_filled_in_before(self):
        # 0.2.0 时在设置里填过自己的应用（权限可能已经批过），终端里的 lark-cli 却登录在另一个应用上。
        os.makedirs(os.path.join(self.work, "data"))
        with open(os.path.join(self.work, "data", "params.json"), "w") as file:
            json.dump({"app_id": "cli_before", "app_secret": "s3cret", "domain": "feishu"}, file)
        self.with_cli()
        self.sign_in()
        # 那个应用还没接上：算没授权，不拿终端里另一个应用的登录充数。
        self.assertEqual(self.run_plugin("status")[0], 1)
        code, out, err = self.run_plugin("login")
        self.assertEqual(code, 0, err)
        self.assertIn("接着用你以前的飞书应用 cli_before", out)
        calls = self.calls()
        added = [call for call in calls if call["args"][:2] == ["profile", "add"]]
        self.assertEqual(len(added), 1)
        self.assertIn("cli_before", added[0]["args"])
        # App Secret 走 stdin，不出现在命令行里。
        self.assertEqual(added[0]["stdin"], "s3cret")
        self.assertFalse(any("s3cret" in call["args"] for call in calls))
        # 不另建应用；授权在插件自己的 profile 上，终端默认那份不动。
        self.assertFalse(any(call["args"][:2] == ["config", "init"] for call in calls))
        self.assertTrue(all(call["profile"] == "aries" for call in calls if call["args"][:2] == ["auth", "login"]))
        self.assertEqual(self.opened_links(), ["https://accounts.feishu.cn/device?code=u1"])
        with open(self.state) as file:
            self.assertEqual(json.load(file)["user"]["scope"], SCOPES)
        # 之后设置里不再有 App Secret，也照样用那个 profile。
        os.remove(os.path.join(self.work, "data", "params.json"))
        self.assertEqual(self.run_plugin("status")[:2], (0, "已授权：阿达\n"))
        self.assertEqual(self.calls()[-1]["profile"], "aries")

    def test_login_says_why_it_did_not_finish(self):
        self.with_cli()
        code, _, err = self.run_plugin("login", FAKE_DENY="1")
        self.assertEqual(code, 1)
        self.assertIn("用户拒绝了授权", err)

    def test_send_goes_out_as_me_to_an_email(self):
        self.with_cli()
        self.sign_in()
        code, out, err = self.run_plugin("send", "--email", "ada@x.com", "--text", "🤖 已评论\nhttps://github.com/acme/app/pull/12")
        self.assertEqual((code, out), (0, "已发送\n"), err)
        call = self.calls()[-1]
        self.assertEqual(call["args"][:5], ["api", "POST", "/open-apis/im/v1/messages", "--as", "user"])
        self.assertEqual(json.loads(call["args"][call["args"].index("--params") + 1]), {"receive_id_type": "email"})
        body = json.loads(call["stdin"])
        self.assertEqual((body["receive_id"], body["msg_type"]), ("ada@x.com", "text"))
        self.assertEqual(json.loads(body["content"]), {"text": "🤖 已评论\nhttps://github.com/acme/app/pull/12"})

    def test_send_to_a_chat_an_open_id_or_me(self):
        self.with_cli()
        self.sign_in()

        def sent():
            call = self.calls()[-1]
            return json.loads(call["args"][call["args"].index("--params") + 1])["receive_id_type"], json.loads(call["stdin"])["receive_id"]

        self.assertEqual(self.run_plugin("send", "--chat", "oc_1", "--text", "hi")[0], 0)
        self.assertEqual(sent(), ("chat_id", "oc_1"))
        self.assertEqual(self.run_plugin("send", "--open-id", "ou_2", "--text", "hi")[0], 0)
        self.assertEqual(sent(), ("open_id", "ou_2"))
        self.assertEqual(self.run_plugin("send", "--me", "--text", "hi")[0], 0)
        self.assertEqual(sent(), ("open_id", "ou_me"))

    def test_send_passes_optional_uuid_for_idempotency(self):
        self.with_cli()
        self.sign_in()
        code, out, err = self.run_plugin("send", "--open-id", "ou_2", "--text", "hi", "--uuid", "atd_1234567890abcdef")
        self.assertEqual((code, out), (0, "已发送\n"), err)
        body = json.loads(self.calls()[-1]["stdin"])
        self.assertEqual(body.get("uuid"), "atd_1234567890abcdef")
        self.assertEqual(self.run_plugin("send", "--open-id", "ou_2", "--text", "hi", "--uuid", "x" * 51)[0], 1)

    def test_a_half_awake_mac_never_refreshes_the_login(self):
        self.with_cli()
        self.sign_in(login="needs_refresh")
        self.mac_capable_of("CPU Network")
        for command in (["send", "--me", "--text", "hi"], ["find", "uno"]):
            code, out, err = self.run_plugin(*command)
            self.assertEqual((code, out), (75, ""), err)
            self.assertIn("等电脑醒来再试", err)
        self.assertTrue(all(call["args"][:2] == ["auth", "status"] for call in self.calls()))
        self.mac_capable_of("CPU Graphics Audio Network")
        self.assertEqual(self.run_plugin("send", "--me", "--text", "hi")[0], 0)

    def test_a_half_awake_mac_sends_with_a_login_still_fresh(self):
        self.with_cli()
        self.sign_in()
        self.mac_capable_of("CPU Network")
        self.assertEqual(self.run_plugin("send", "--me", "--text", "hi")[0], 0)

    def test_an_unreadable_power_state_does_not_hold_messages_back(self):
        self.with_cli()
        self.sign_in(login="needs_refresh")
        executable(os.path.join(self.work, "pmset"), "#!/bin/sh\nexit 1\n")
        self.assertEqual(self.run_plugin("send", "--me", "--text", "hi")[0], 0)
        self.assertEqual(self.run_plugin("send", "--me", "--text", "hi", FEISHU_PMSET="/nowhere/pmset")[0], 0)

    def test_a_lost_login_is_told_apart_from_none_yet(self):
        self.with_cli()
        self.assertEqual(self.run_plugin("send", "--me", "--text", "hi")[0], 1)
        self.assertEqual(self.run_plugin("status")[0], 1)
        self.sign_in(login="missing")
        code, _, err = self.run_plugin("status")
        self.assertEqual((code, err), (77, "登录已失效，需要重新授权\n"))
        code, _, err = self.run_plugin("send", "--me", "--text", "hi")
        self.assertEqual(code, 77)
        self.assertIn("重新授权", err)
        self.assertEqual(self.messages_sent(), [])
        self.assertEqual(self.run_plugin("login")[0], 0)
        self.assertEqual(self.run_plugin("status")[:2], (0, "已授权：阿达\n"))

    def test_a_login_lost_while_sending_is_said_at_once(self):
        self.with_cli()
        self.sign_in(login="needs_refresh")
        self.assertEqual(self.run_plugin("send", "--me", "--text", "hi", FAKE_REFRESH_LOST="1")[0], 77)

    def test_send_says_why_it_failed(self):
        self.with_cli()
        self.sign_in()
        code, out, err = self.run_plugin("send", "--email", "nobody@x.com", "--text", "hi")
        self.assertEqual((code, out), (1, ""))
        # github-pr-watch 认这两样来判断「飞书不认这个人」。
        self.assertIn("230001", err)
        self.assertIn("invalid receive_id", err)
        self.assertEqual(self.run_plugin("send", "--text", "hi")[0], 1)
        self.assertEqual(self.run_plugin("send", "--email", "a@x.com")[0], 1)
        os.remove(self.state)
        code, _, err = self.run_plugin("send", "--open-id", "ou_2", "--text", "hi")
        self.assertEqual(code, 1)
        self.assertIn("授权", err)

    def test_find_lists_who_is_called_that(self):
        self.with_cli()
        self.sign_in()
        code, out, err = self.run_plugin("find", "uno")
        self.assertEqual((code, json.loads(out)), (0, {"name": "吴诺 Uno", "open_id": "ou_uno"}), err)
        self.assertEqual(self.calls()[-1]["args"], ["contact", "+search-user", "--query", "uno", "--as", "user", "--format", "json"])
        # 没有这个人：不算失败，什么也不列。
        code, out, err = self.run_plugin("find", "nobody")
        self.assertEqual((code, out), (0, ""))
        self.assertIn("没有找到", err)
        # 权限还没给：说清要做什么。
        code, out, err = self.run_plugin("find", "未授权")
        self.assertEqual(code, 1)
        self.assertIn("contact:user:search", err)
        self.assertIn("重新", err)
        self.assertEqual(self.run_plugin("find")[0], 1)


if __name__ == "__main__":
    unittest.main()
