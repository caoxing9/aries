#!/bin/sh
# notify 的通知和配对，对着假的 gh 和假的 aries 跑：sh test_notify.sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"

# 假的 gh：登录的是 $FAKE_ME，时间线上请求我 review 的是 $FAKE_REQUESTER，
# 提交记录里的邮箱是 $FAKE_COMMIT_EMAIL。
cat >"$work/bin/gh" <<'SH'
#!/bin/sh
case "$*" in
"api user "* | "api user") printf '%s\n' "${FAKE_ME:-me}" ;;
"api users/"*) printf '%s\n' "${FAKE_NAME:-}" ;;
"pr view"*) echo "修个小问题" ;;
*timeline*) [ -n "${FAKE_REQUESTER:-}" ] && printf '%s\n' "$FAKE_REQUESTER" || true ;;
*) printf '%s\n' "${FAKE_COMMIT_EMAIL:-}" ;;
esac
SH
# 假的 aries：记下每次调用；飞书只认 ada@x.com 和 ou_ 开头的；plugin set 把值存下。
cat >"$work/bin/aries" <<'SH'
#!/bin/sh
# 找人不算发消息，不记。
[ "$3" = find ] || printf '%s\n' "$*" | head -1 >>"$FAKE_LOG"
case "$1 $2 $3" in
"use feishu find") [ -n "${FAKE_FIND:-}" ] && printf '%s\n' "$FAKE_FIND" || true ;;
"use feishu send")
    case "$4 $5" in "--me "* | *" ada@x.com" | *" ou_"*) echo 已发送 ;; *) echo "飞书 /open-apis/im/v1/messages：230001 invalid receive_id" >&2; exit 1 ;; esac
    ;;
"plugin set "*) printf '%s' "${4#people=}" >"$FAKE_PEOPLE" ;;
esac
case "$1 $2" in
"plugin set") printf '%s' "${4#people=}" >"$FAKE_PEOPLE" ;;
esac
SH
chmod +x "$work/bin/gh" "$work/bin/aries"

export PATH="$work/bin:/usr/bin:/bin" FAKE_LOG="$work/log" FAKE_PEOPLE="$work/people" ARIES_PLUGIN_DATA="$work/plugin-data/github-pr-watch"
export ARIES_ACTION=reply ARIES_TEXT="已 approve" ARIES_VAR_AUTHOR=Uno-FN ARIES_VAR_REPO=acme/app ARIES_VAR_NUMBER=12 ARIES_VAR_URL=https://github.com/acme/app/pull/12
failed=0
check() { # 说明 期望 实际
    if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: 期望「$2」，得到「$3」"; failed=1; fi
}
last() { tail -1 "$FAKE_LOG" 2>/dev/null | cut -d' ' -f1-5; }

# 没写对应关系：用提交记录里的邮箱。
FAKE_COMMIT_EMAIL=ada@x.com ARIES_PARAM_PEOPLE="" "$here/notify" reply >/dev/null
check "提交记录里的邮箱飞书认得就发" "use feishu send --email ada@x.com" "$(last)"

# 飞书不认这个邮箱：说不知道是谁，让 AI 去配对。
said=$(FAKE_COMMIT_EMAIL=uno@corp.com ARIES_PARAM_PEOPLE="" "$here/notify" reply 2>&1) && code=0 || code=$?
check "飞书不认的邮箱算失败" 1 "$code"
case "$said" in *"不知道 @Uno-FN 在飞书里是谁"*"先配对"*) ok=yes ;; *) ok=$said ;; esac
check "并说清要先配对" yes "$ok"

# 没有邮箱可试，也一样。
said=$(FAKE_COMMIT_EMAIL="" ARIES_PARAM_PEOPLE="" "$here/notify" reply 2>&1) && code=0 || code=$?
case "$said" in *"不知道 @Uno-FN 在飞书里是谁"*) ok=yes ;; *) ok=$said ;; esac
check "没有邮箱可试也是不知道是谁" "1 yes" "$code $ok"

# 配对：记在对应关系里，别人的留着，同一个账号的旧的换掉。
ARIES_PARAM_PEOPLE="bob=bob@x.com, uno-fn=old@x.com" "$here/notify" use pair Uno-FN ou_uno "吴诺 Uno" >/dev/null
check "配对写进对应关系" "bob=bob@x.com,uno-fn=ou_uno:吴诺 Uno" "$(cat "$FAKE_PEOPLE")"
check "写的是这个插件自己的设置" "plugin set github-pr-watch" "$(tail -1 "$FAKE_LOG" | cut -d' ' -f1-3)"

# 记下之后直接按 open_id 发，不再看提交记录。
FAKE_COMMIT_EMAIL=uno@corp.com ARIES_PARAM_PEOPLE="$(cat "$FAKE_PEOPLE")" "$here/notify" reply >/dev/null
check "配对过的按 open_id 发" "use feishu send --open-id ou_uno" "$(last)"

# 你自己写的邮箱照旧。
ARIES_PARAM_PEOPLE="uno-fn=ada@x.com" "$here/notify" reply >/dev/null
check "写了邮箱的按邮箱发" "use feishu send --email ada@x.com" "$(last)"

# 乱写的 open_id 不收。
"$here/notify" use pair uno-fn "not an id" >/dev/null 2>&1 && code=0 || code=$?
check "不是 open_id 的不记" 2 "$code"

# 关了通知，或不是在说结论：什么也不发。
before=$(wc -l <"$FAKE_LOG" | tr -d ' ')
ARIES_PARAM_NOTIFY=no "$here/notify" reply
ARIES_ACTION=done "$here/notify" reply
check "关了通知或不是结论时不发" "$before" "$(wc -l <"$FAKE_LOG" | tr -d ' ')"

# 开始 review 时：告诉请求我的人，按记下的对应关系发。
ARIES_ACTION=ack FAKE_REQUESTER=Bob ARIES_PARAM_PEOPLE="bob=ou_bob:鲍勃,uno-fn=ada@x.com" "$here/notify" reply >/dev/null
check "开始时告诉请求我的人" "use feishu send --open-id ou_bob" "$(last)"
case "$(tail -1 "$FAKE_LOG")" in *"我在 review 你的 PR #12"*) ok=yes ;; *) ok=$(tail -1 "$FAKE_LOG") ;; esac
check "说的是我在 review" yes "$ok"

# 时间线上找不到，或是我自己加的：告诉作者。
ARIES_ACTION=ack FAKE_REQUESTER="" ARIES_PARAM_PEOPLE="uno-fn=ada@x.com" "$here/notify" reply >/dev/null
check "找不到请求的人就告诉作者" "use feishu send --email ada@x.com" "$(last)"
ARIES_ACTION=ack FAKE_ME=me FAKE_REQUESTER=me ARIES_PARAM_PEOPLE="uno-fn=ada@x.com" "$here/notify" reply >/dev/null
check "我自己加的也告诉作者" "use feishu send --email ada@x.com" "$(last)"

# 不知道对方在飞书里是谁：不告诉对方，也不算失败；只告诉我自己。
before=$(wc -l <"$FAKE_LOG" | tr -d ' ')
ARIES_ACTION=ack FAKE_REQUESTER=stranger FAKE_COMMIT_EMAIL="" ARIES_PARAM_PEOPLE="" "$here/notify" reply 2>/dev/null && code=0 || code=$?
check "不知道是谁时只告诉我自己" "0 $((before + 1)) use feishu send --me" "$code $(wc -l <"$FAKE_LOG" | tr -d ' ') $(last | cut -d' ' -f1-4)"

# 开始时也告诉我自己：AI 开始替我 review 哪个 PR。
grep -q "send --me --text 🤖 AI 助手开始替你 review PR #12「修个小问题」" "$FAKE_LOG" && ok=yes || ok=no
check "开始时告诉我自己" yes "$ok"

# 关了这两项：什么也不发。
before=$(wc -l <"$FAKE_LOG" | tr -d ' ')
ARIES_ACTION=ack ARIES_PARAM_NOTIFY_START=no ARIES_PARAM_NOTIFY_ME=no FAKE_REQUESTER=Bob ARIES_PARAM_PEOPLE="bob=ou_bob" "$here/notify" reply
check "关了开始通知时不发" "$before" "$(wc -l <"$FAKE_LOG" | tr -d ' ')"

# 没配对过：用 GitHub 昵称在飞书里找，只找到一个人才认，认了就记下。
: >"$FAKE_PEOPLE"
ARIES_ACTION=ack FAKE_REQUESTER=nee FAKE_COMMIT_EMAIL="" FAKE_NAME="Nee Chen" FAKE_FIND='{"name": "倪晨钦", "open_id": "ou_nee"}' ARIES_PARAM_PEOPLE="" "$here/notify" reply >/dev/null
check "用名字找到唯一一个人就发" "use feishu send --open-id ou_nee" "$(last)"
check "并记下这个人" "nee=ou_nee:倪晨钦" "$(cat "$FAKE_PEOPLE")"
# 找到好几个：不猜，不发。
before=$(wc -l <"$FAKE_LOG" | tr -d ' ')
ARIES_ACTION=ack ARIES_PARAM_NOTIFY_ME=no FAKE_REQUESTER=lee FAKE_COMMIT_EMAIL="" FAKE_NAME="Lee" FAKE_FIND='{"name": "李一", "open_id": "ou_1"}
{"name": "李二", "open_id": "ou_2"}' ARIES_PARAM_PEOPLE="" "$here/notify" reply 2>/dev/null
check "找到几个人时不猜" "$before" "$(wc -l <"$FAKE_LOG" | tr -d ' ')"

# 又请求了一次（接着原来的对话）：说我在重新看。
ARIES_ACTION=ack ARIES_FOLLOW_UP=1 FAKE_REQUESTER=Bob ARIES_PARAM_PEOPLE="bob=ou_bob" "$here/notify" reply >/dev/null
case "$(tail -1 "$FAKE_LOG")" in *"--open-id ou_bob"*"我在重新看你的 PR #12"*) ok=yes ;; *) ok=$(tail -1 "$FAKE_LOG") ;; esac
check "又请求时说我在重新看" yes "$ok"

# 有人在 PR 里 @我：开始时只告诉我自己；结论告诉 @我的人。
before=$(wc -l <"$FAKE_LOG" | tr -d ' ')
ARIES_ACTION=ack ARIES_VAR_KIND=mention ARIES_VAR_WHO=Bob ARIES_PARAM_PEOPLE="bob=ou_bob" "$here/notify" reply >/dev/null
check "被 @ 时开始只告诉我自己" "$((before + 1)) use feishu send --me" "$(wc -l <"$FAKE_LOG" | tr -d ' ') $(last | cut -d' ' -f1-4)"
ARIES_VAR_KIND=mention ARIES_VAR_WHO=Bob ARIES_PARAM_PEOPLE="bob=ou_bob,uno-fn=ada@x.com" "$here/notify" reply >/dev/null
case "$(tail -1 "$FAKE_LOG")" in *"--open-id ou_bob"*"关于你在 PR #12 里 @我的"*) ok=yes ;; *) ok=$(tail -1 "$FAKE_LOG") ;; esac
check "被 @ 时结论告诉 @我的人" yes "$ok"

# 只读预览子命令（notify preview-remind）：仅解析飞书目标与完整文案，绝不发消息。
before=$(wc -l <"$FAKE_LOG" | tr -d ' ')
prev_out=$(ARIES_PARAM_PEOPLE="uno-fn=ou_uno:吴诺" "$here/notify" preview-remind <<'JSON'
{"params":{"author":"Uno-FN","repo":"acme/app","number":412,"url":"https://github.com/acme/app/pull/412"},"draftText":"吴诺，请看下兼容代码"}
JSON
)
check "notify preview-remind 不发消息" "$before" "$(wc -l <"$FAKE_LOG" | tr -d ' ')"
case "$prev_out" in *'"destination": "吴诺 (ou_uno)"'*'"targetKind": "--open-id"'*'"targetValue": "ou_uno"'*'https://github.com/acme/app/pull/412'*) ok=yes ;; *) ok=$prev_out ;; esac
check "notify preview-remind 返回规范收件人与完整内容" yes "$ok"

# 配对过的情况下，即使没有 gh 也能完成 preview-remind。
no_gh_bin="$work/no-gh-bin"
mkdir -p "$no_gh_bin"
cp "$work/bin/aries" "$no_gh_bin/aries"
prev_no_gh=$(PATH="$no_gh_bin:/usr/bin:/bin" ARIES_PARAM_PEOPLE="uno-fn=ou_uno:吴诺" "$here/notify" preview-remind <<'JSON'
{"params":{"author":"Uno-FN"},"draftText":"第一行\n第二行"}
JSON
)
case "$prev_no_gh" in *'"ok": true'*'"targetValue": "ou_uno"'*) ok=yes ;; *) ok=$prev_no_gh ;; esac
check "notify preview-remind 已配对时缺少 gh 且空字段仍成功" yes "$ok"

# 待办一键提醒（notify remind）：按 confirmedPreview 精准发送并透传 --uuid 幂等键。
remind_out=$(ARIES_PARAM_PEOPLE="uno-fn=ou_uno:吴诺" "$here/notify" remind <<'JSON'
{"idempotencyKey":"atd_0123456789abcdef0123456789abcdef0123","params":{"author":"Uno-FN","repo":"acme/app","number":412},"confirmedPreview":{"targetKind":"--open-id","targetValue":"ou_uno","destination":"吴诺 (ou_uno)","text":"吴诺，PR #412 里的兼容代码\n这周可以删掉了吗？*$(echo safe)*"}}
JSON
)
check "notify remind 按 open_id 发飞书" "use feishu send --open-id ou_uno" "$(last)"
case "$(tail -1 "$FAKE_LOG")" in *"--uuid atd_0123456789abcdef0123456789abcdef0123"*) ok=yes ;; *) ok=$(tail -1 "$FAKE_LOG") ;; esac
check "notify remind 透传幂等键 uuid" yes "$ok"
case "$remind_out" in *'"ok": true'*) ok=yes ;; *) ok=$remind_out ;; esac
check "notify remind 返回成功 JSON" yes "$ok"

# notify remind 缺少 confirmedPreview 时严格拒绝发送（不允许回退直发）。
before=$(wc -l <"$FAKE_LOG" | tr -d ' ')
if reject_out=$(ARIES_PARAM_PEOPLE="uno-fn=ou_uno:吴诺" "$here/notify" remind <<'JSON'
{"params":{"author":"Uno-FN"},"draftText":"未确认直发"}
JSON
); then
  reject_code=0
else
  reject_code=$?
fi
check "notify remind 缺 confirmedPreview 退出非零" 1 "$reject_code"
check "notify remind 缺 confirmedPreview 不发消息" "$before" "$(wc -l <"$FAKE_LOG" | tr -d ' ')"
case "$reject_out" in *'"ok": false'*) ok=yes ;; *) ok=$reject_out ;; esac
check "notify remind 缺 confirmedPreview 返回拒绝 JSON" yes "$ok"

# notify remind 明确飞书拒收（230001 invalid receive_id）返回 definite（不含 uncertain: true）。
if def_out=$(ARIES_PARAM_PEOPLE="uno-fn=bad@x.com" "$here/notify" remind <<'JSON'
{"idempotencyKey":"atd_definite","confirmedPreview":{"targetKind":"--email","targetValue":"bad@x.com","destination":"bad@x.com","text":"请看下兼容代码"}}
JSON
); then
  def_code=0
else
  def_code=$?
fi
check "notify remind 飞书明确拒收退出非零" 1 "$def_code"
case "$def_out" in *'"uncertain": true'*) ok=no ;; *'"ok": false'*) ok=yes ;; *) ok=$def_out ;; esac
check "notify remind 飞书明确拒收归类为 definite 非 uncertain" yes "$ok"

# notify remind 遇到内层 RPC 超时（exit 124 / deadline has elapsed）必须归类为 uncertain: true。
timeout_bin="$work/timeout-bin"
mkdir -p "$timeout_bin"
cat >"$timeout_bin/aries" <<'SH'
#!/bin/sh
echo "deadline has elapsed" >&2
exit 124
SH
chmod +x "$timeout_bin/aries"
if to_out=$(PATH="$timeout_bin:/usr/bin:/bin" "$here/notify" remind <<'JSON'
{"idempotencyKey":"atd_timeout","confirmedPreview":{"targetKind":"--open-id","targetValue":"ou_uno","destination":"吴诺 (ou_uno)","text":"请看下兼容代码"}}
JSON
); then
  to_code=0
else
  to_code=$?
fi
check "notify remind 内层 RPC 超时退出非零" 1 "$to_code"
case "$to_out" in *'"ok": false'*'"uncertain": true'*) ok=yes ;; *) ok=$to_out ;; esac
check "notify remind 内层 RPC 超时归类为 uncertain 避免重复发送" yes "$ok"

never_sent_bin="$work/never-sent-bin"
mkdir -p "$never_sent_bin"
cp "$work/bin/gh" "$never_sent_bin/gh"
cat >"$never_sent_bin/aries" <<'SH'
#!/bin/sh
echo "还没有发出去" >&2
exit "$FAKE_CODE"
SH
chmod +x "$never_sent_bin/aries"
for expected in 75:75 77:77 1:1 124:1; do
  code=0
  FAKE_CODE=${expected%%:*} PATH="$never_sent_bin:/usr/bin:/bin" ARIES_PARAM_PEOPLE="uno-fn=ou_uno:吴诺" "$here/notify" reply >/dev/null 2>&1 || code=$?
  check "飞书以 ${expected%%:*} 失败时 notify reply 的退出码" "${expected##*:}" "$code"
done
unsent_out=$(FAKE_CODE=75 PATH="$never_sent_bin:/usr/bin:/bin" "$here/notify" remind <<'JSON' || true
{"idempotencyKey":"atd_unsent","confirmedPreview":{"targetKind":"--open-id","targetValue":"ou_uno","destination":"吴诺 (ou_uno)","text":"请看下兼容代码"}}
JSON
)
case "$unsent_out" in *'"uncertain": true'*) ok=no ;; *'"ok": false'*) ok=yes ;; *) ok=$unsent_out ;; esac
check "notify remind 没发出去的不算 uncertain" yes "$ok"

# todo-check：测试 waiting / still_open / resolved / 不可达分支 / 截断内容 / 非法 base64 不误判。
cat >"$work/bin/gh" <<'SH'
#!/bin/sh
case "$*" in
"api repos/acme/app/pulls/1") echo '{"state":"open","merged_at":null,"base":{"ref":"main"}}' ;;
"api repos/acme/app/pulls/2") echo '{"state":"closed","merged_at":"2026-12-01T00:00:00Z","base":{"ref":"main"}}' ;;
"api repos/acme/app/pulls/3") echo '{"state":"closed","merged_at":"2026-12-01T00:00:00Z","base":{"ref":"deleted-branch"}}' ;;
"api repos/acme/app/branches/main") echo '{"name":"main"}' ;;
"api repos/acme/app/branches/deleted-branch") echo "HTTP 404 Not Found" >&2; exit 1 ;;
"api repos/acme/app/contents/a.ts?ref=main") echo '{"type":"file","encoding":"base64","size":18,"content":"bGVnYWN5X2ZhbGxiYWNrKCkK"}' ;;
"api repos/acme/app/contents/b.ts?ref=main") echo '{"type":"file","encoding":"base64","size":13,"content":"Y2xlYW5fY29kZSgpCg=="}' ;;
"api repos/acme/app/contents/large.ts?ref=main") echo '{"type":"file","encoding":"base64","size":2000000,"content":""}' ;;
"api repos/acme/app/contents/trunc.ts?ref=main") echo '{"type":"file","encoding":"base64","size":500,"content":"Y2xlYW5fY29kZSgpCg=="}' ;;
"api repos/acme/app/contents/badb64.ts?ref=main") echo '{"type":"file","encoding":"base64","size":13,"content":"!!!not-base64!!!"}' ;;
"api repos/acme/app/contents/dir%20with%20space/gone.ts?ref=main") echo "HTTP 404 Not Found" >&2; exit 1 ;;
"api repos/acme/app/contents/a.ts?ref=deleted-branch") echo "HTTP 404 Not Found" >&2; exit 1 ;;
*) echo "HTTP 404 Not Found" >&2; exit 1 ;;
esac
SH
chmod +x "$work/bin/gh"
tc1=$("$here/todo-check" <<'JSON'
{"params":{"repo":"acme/app","number":1,"file":"a.ts","needle":"legacy_fallback"}}
JSON
)
case "$tc1" in *'"outcome": "waiting"'*) ok=yes ;; *) ok=$tc1 ;; esac
check "todo-check 未合并 PR 返回 waiting" yes "$ok"

tc2=$("$here/todo-check" <<'JSON'
{"params":{"repo":"acme/app","number":2,"file":"a.ts","needle":"legacy_fallback"}}
JSON
)
case "$tc2" in *'"outcome": "still_open"'*) ok=yes ;; *) ok=$tc2 ;; esac
check "todo-check 兼容代码还在返回 still_open" yes "$ok"

tc3=$("$here/todo-check" <<'JSON'
{"params":{"repo":"acme/app","number":2,"file":"b.ts","needle":"legacy_fallback"}}
JSON
)
case "$tc3" in *'"outcome": "resolved"'*) ok=yes ;; *) ok=$tc3 ;; esac
check "todo-check 兼容代码已删返回 resolved" yes "$ok"

tc4=$("$here/todo-check" <<'JSON'
{"params":{"repo":"acme/app","number":2,"file":"dir with space/gone.ts","needle":"legacy_fallback"}}
JSON
)
case "$tc4" in *'"outcome": "resolved"'*) ok=yes ;; *) ok=$tc4 ;; esac
check "todo-check 含空格路径文件在可达分支删除返回 resolved" yes "$ok"

tc5=$("$here/todo-check" <<'JSON'
{"params":{"repo":"acme/app","number":3,"file":"a.ts","needle":"legacy_fallback"}}
JSON
)
case "$tc5" in *'"outcome": "unknown"'*) ok=yes ;; *) ok=$tc5 ;; esac
check "todo-check 分支不可达的 404 返回 unknown 不误判" yes "$ok"

tc6=$("$here/todo-check" <<'JSON'
{"params":{"repo":"acme/app","number":2,"file":"large.ts","needle":"legacy_fallback"}}
JSON
)
case "$tc6" in *'"outcome": "unknown"'*) ok=yes ;; *) ok=$tc6 ;; esac
check "todo-check 大文件空内容返回 unknown 不误判" yes "$ok"

tc7=$("$here/todo-check" <<'JSON'
{"params":{"repo":"acme/app","number":2,"file":"trunc.ts","needle":"legacy_fallback"}}
JSON
)
case "$tc7" in *'"outcome": "unknown"'*) ok=yes ;; *) ok=$tc7 ;; esac
check "todo-check 截断文件（size 不匹配）返回 unknown 不误判" yes "$ok"

tc8=$("$here/todo-check" <<'JSON'
{"params":{"repo":"acme/app","number":2,"file":"badb64.ts","needle":"legacy_fallback"}}
JSON
)
case "$tc8" in *'"outcome": "unknown"'*) ok=yes ;; *) ok=$tc8 ;; esac
check "todo-check 非法 base64 返回 unknown 不误判" yes "$ok"

exit "$failed"
