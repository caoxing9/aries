# 智能体与服务商

Aries 能运行哪些智能体，各自需要什么，以及怎么添加另一个账号或 API。

## 智能体

| 智能体 | 需要 | 登录 |
|---|---|---|
| Claude Code | `claude` 命令 | 在终端里用它自己的登录 |
| Codex | `codex` 命令 | 在「设置 › 服务商」里，或用它自己的登录 |
| Gemini CLI | `gemini` 命令，Node.js 20 及以上 | 它自己的登录 |
| Antigravity | `agy` 命令，1.5.1 及以上、低于 2 | Google 账号，在「设置 › 服务商」里 |
| Grok Build | 2.x 版本的命令 | `grok login` |
| DeepSeek Harness（预览） | `dsh` 命令，0.3.0-rc.3 及以上，Node.js 24 | API key |

「设置 › 服务商」会显示装了哪些，能装的可以在这里安装和更新。智能体用的是它在终端里的那套配置：`CLAUDE.md`、`AGENTS.md`、hooks 和配置文件都照常生效。

### Antigravity

点登录，浏览器会打开 Google 的页面。把页面上显示的授权码复制下来，粘贴回 Aries。

### Grok Build

安装 [Grok Build 2.x 命令](https://docs.grok.com/build/overview)，然后运行 `grok login`。如果还在用 1.x，见它的[升级指南](https://docs.grok.com/build/whats-new)。

### DeepSeek Harness

在「设置 › 服务商」里安装，或者自己安装：

```sh
npm install -g @deepseek-ai/dsh
```

然后在同一页填上 API key。Base URL 留空就是用 DeepSeek 官方接口。

## 添加账号或 API

「设置 › 服务商 › 添加服务商」可以添加：

- **另一个账号**，属于你已经在用的智能体，例如工作一个、个人一个。登录各自独立。
- **API 接口**，让智能体用它来运行。DeepSeek、Z.AI 等有预设，填上 key 就行，DeepSeek 的模型就能跑在 Claude Code 里。

添加之后，它会和其他服务商一起出现在模型选择器里。Aries 只用你选的那个，不会自己换。

## 模型

点输入框下方的模型名字，可以换模型、思考深度或智能体，常用的可以加星标。顺序、隐藏哪些、新对话默认用哪个，都在「设置」里。
