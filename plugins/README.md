# 随 Aries 自带的集成和插件

这里的每个文件夹是一个集成或一个插件，看它的 `.aries-plugin/` 里放的是哪份清单：

- `.aries-plugin/integration.json`：**集成**，连上一个平台。管授权、能调用的命令和能盯着的事（触发器），不关心拿来做什么。
- `.aries-plugin/plugin.json`：**插件**，别人做好的自动化。清单只写名字、依赖和它自己的设置；内容按文件夹放：`automations/<id>/`（`automation.json` 加 `prompt.md`）、`skills/<名字>/SKILL.md`、`.mcp.json`。

清单放在 `.aries-plugin/` 下，和 Claude Code 的 `.claude-plugin/`、Codex 的 `.codex-plugin/` 并排，技能和 `.mcp.json` 也是它们的格式，所以同一个文件夹可以同时是三家的插件。

打包时它们被放到服务程序旁边，服务启动后直接可用，不需要安装。清单里写了 `"optional": true` 的例外：一开始是收起的，用户在「集成」页里加上才有。

| 文件夹 | 种类 | 是什么 |
|---|---|---|
| `github` | 集成 | 用本机 `gh` 的登录。提供触发器「有人请求我 review」「仓库里有新 issue」（每 5 分钟看一次，自动化页的「处理新 issue」用的就是它） |
| `feishu` | 集成 | 用你本人的飞书身份登录一次，供自动化按名字找同事、给同事发消息 |
| `agent-usage` | 集成（可选） | 「Antigravity 与 Grok 用量」：把这两个 Agent 的套餐余量加进用量（右上角的余量、用量页、额度提醒）。默认不在，在「集成」页的「Aries 自带」里点一下才加上，加上后可以关掉。Antigravity 用 `agy usage --json`（1.5.22 起，给它一个自己的 HOME 和一份令牌副本；更早的 CLI 没有这条命令，改用它的登录向 Google 查询），Grok 用 `grok usage --json`，说不出时问它 ACP 的 `_x.ai/billing` |
| `github-pr-watch` | 插件 | 「GitHub PR 值守」：有人请求你 review 时，在飞书告诉请求的人你在 review，替你 review：问题按级别写在对应的代码行上、整体给出评级，并在飞书通知作者。依赖上面两个集成 |

清单的写法见 [服务指南](../docs/native-service.md#集成与插件)。在「集成」页里安装一个同 id 的包会替换这里自带的那个。

要把配好的东西交给同事，不用替换自带的包：在卡片上点「存为文件用于分享」得到一个 `.aries` 文件，里面是设置（可以不带密钥）和一条配好的自动化；自带的包只记名字，不重复打包。对方在同一页点「选择文件…」导入。

各自的测试：`python3 plugins/agent-usage/test_usage.py`、`python3 plugins/feishu/test_feishu.py`、`sh plugins/github-pr-watch/test_notify.sh`、`sh plugins/github/test_watch.sh`。
