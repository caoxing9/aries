#!/bin/sh
# watch 的探测对着假的 gh 跑：sh test_watch.sh（要有 jq，代替 gh 自带的 --jq）
set -eu
here=$(cd "$(dirname "$0")" && pwd)
command -v jq >/dev/null || { echo "跳过：没有 jq"; exit 0; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"

# 假的 gh：登录的是 me；graphql 记下搜索条件，按是哪个查询回一份写好的结果，
# --jq 的表达式交给 jq。
cat >"$work/bin/gh" <<'SH'
#!/bin/sh
q="" expr="" prev=""
for arg in "$@"; do
    case "$prev" in
    -f) case "$arg" in q=*) q=${arg#q=} ;; esac ;;
    --jq) expr=$arg ;;
    esac
    prev=$arg
done
case "$1 $2" in
"api user") echo me ;;
"api graphql")
    printf '%s\n' "$q" >>"$FAKE_LOG"
    case "$q" in
    is:pr*) echo '{"data":{"search":{"nodes":[]}}}' | jq -c "$expr" ;;
    *sort:created-desc*) jq -c "$expr" "$FAKE_DIR/created.json" ;;
    *) jq -c "$expr" "$FAKE_DIR/updated.json" ;;
    esac
    ;;
*) echo "假的 gh 不认得：$*" >&2; exit 1 ;;
esac
SH
chmod +x "$work/bin/gh"

# 新开的：#7（ada 开的），#6（开的人账号删了），还有一个不是 issue 的结果。
cat >"$work/created.json" <<'JSON'
{"data":{"search":{"nodes":[
  {"url":"https://github.com/acme/app/issues/7","number":7,"repository":{"nameWithOwner":"acme/app"},"author":{"login":"ada"}},
  {"url":"https://github.com/acme/app/issues/6","number":6,"repository":{"nameWithOwner":"acme/app"},"author":null},
  {}
]}}}
JSON
# 最近有动静的：#7 bob 评论过、之后我回了；#5 只有我、机器人和删了的账号评论过；#4 没有评论。
cat >"$work/updated.json" <<'JSON'
{"data":{"search":{"nodes":[
  {"url":"https://github.com/acme/app/issues/7","number":7,"repository":{"nameWithOwner":"acme/app"},"author":{"login":"ada"},
   "comments":{"nodes":[
     {"databaseId":100,"author":{"login":"ada","__typename":"User"}},
     {"databaseId":101,"author":{"login":"bob","__typename":"User"}},
     {"databaseId":102,"author":{"login":"me","__typename":"User"}}]}},
  {"url":"https://github.com/acme/app/issues/5","number":5,"repository":{"nameWithOwner":"acme/app"},"author":{"login":"me"},
   "comments":{"nodes":[
     {"databaseId":201,"author":{"login":"me","__typename":"User"}},
     {"databaseId":202,"author":{"login":"github-actions","__typename":"Bot"}},
     {"databaseId":203,"author":null}]}},
  {"url":"https://github.com/acme/app/issues/4","number":4,"repository":{"nameWithOwner":"acme/app"},"author":{"login":"ada"},
   "comments":{"nodes":[]}}
]}}}
JSON

export PATH="$work/bin:/usr/bin:/bin" FAKE_LOG="$work/log" FAKE_DIR="$work"
unset ARIES_PARAM_REPOS ARIES_PROJECT_DIR WATCH_QUERY
failed=0
check() { # 说明 期望 实际
    if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: 期望「$2」，得到「$3」"; failed=1; fi
}
# 一个 origin 指向 $1 的项目目录。
project() {
    dir=$(mktemp -d "$work/project.XXXXXX")
    git -C "$dir" init -q
    git -C "$dir" remote add origin "$1"
    printf '%s' "$dir"
}
searched() { sed -n "${1}p" "$FAKE_LOG"; }

# 选了仓库：owner/repo 和 owner/* 都写进搜索条件。
: >"$FAKE_LOG"
out=$(ARIES_PARAM_REPOS="acme/app,octo/*" "$here/watch" issues)
check "新 issue 的搜索条件" "is:issue is:open archived:false sort:created-desc repo:acme/app user:octo" "$(searched 1)"
check "评论的搜索条件" "is:issue archived:false sort:updated-desc repo:acme/app user:octo" "$(searched 2)"
check "新开的两个、接着的一个" 3 "$(printf '%s\n' "$out" | wc -l | tr -d ' ')"
check "新 issue 的事件：每个 issue 一次（opened），thread 是它的地址" \
    '{"id":"https://github.com/acme/app/issues/7","thread":"https://github.com/acme/app/issues/7","vars":{"author":"ada","kind":"opened","number":"7","repo":"acme/app","url":"https://github.com/acme/app/issues/7"}}' \
    "$(printf '%s\n' "$out" | sed -n 1p | jq -S -c .)"
check "开的人账号删了：author 是空的" '""' "$(printf '%s\n' "$out" | sed -n 2p | jq -c .vars.author)"
check "别人的最新评论：只接着处理过的（follow，comment），说是谁" \
    '{"follow":true,"id":"https://github.com/acme/app/issues/7@comment:101","thread":"https://github.com/acme/app/issues/7","vars":{"author":"ada","kind":"comment","number":"7","repo":"acme/app","url":"https://github.com/acme/app/issues/7","who":"bob"}}' \
    "$(printf '%s\n' "$out" | sed -n 3p | jq -S -c .)"
check "我自己、机器人、删了的账号的评论不算" "" "$(printf '%s\n' "$out" | grep 'issues/5' || true)"

# 没选仓库：盯任务所在项目自己的仓库，origin 怎么写都认。
for origin in git@github.com:acme/app.git https://github.com/acme/app https://github.com/acme/app.git ssh://git@github.com/acme/app.git; do
    : >"$FAKE_LOG"
    ARIES_PROJECT_DIR=$(project "$origin") "$here/watch" issues >/dev/null
    check "没选仓库时用项目的 origin（$origin）" "is:issue is:open archived:false sort:created-desc repo:acme/app" "$(searched 1)"
done

# 项目不在 GitHub 上，又没选仓库：失败，并说清要选仓库。
said=$(ARIES_PROJECT_DIR=$(project https://gitlab.com/acme/app.git) "$here/watch" issues 2>&1) && code=0 || code=$?
case "$said" in *"在触发器里选要盯的仓库"*) ok=yes ;; *) ok=$said ;; esac
check "不在 GitHub 上的项目要先选仓库" "1 yes" "$code $ok"

# 写得不对的仓库范围：失败。
ARIES_PARAM_REPOS="acme" "$here/watch" issues >/dev/null 2>&1 && code=0 || code=$?
check "仓库范围要 owner/* 或 owner/repo" 1 "$code"

# 「有人请求我 review」的搜索条件照旧。
: >"$FAKE_LOG"
ARIES_PARAM_REPOS="acme/app,octo/*" "$here/watch" probe >/dev/null
check "PR 的搜索条件" "is:pr is:open archived:false review-requested:@me repo:acme/app user:octo" "$(searched 1)"
check "@我 的搜索条件" "is:pr is:open archived:false mentions:me  repo:acme/app user:octo" "$(searched 2)"

exit $failed
