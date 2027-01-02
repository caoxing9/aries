# Rust 宿主服务

桌面端按需启动 `aries-service`。它在本机回环地址上监听，通过每次启动生成的凭证验证连接。局域网和自托管中继沿用 Aries 的加密桥接。设置里留空中继地址表示只使用局域网。

## 开发

```sh
cargo build --locked -p aries-service
target/debug/aries-service daemon start
target/debug/aries-service daemon stop
```

`daemon run` 可以在前台运行。默认服务目录为 `~/.aries/service`，其中 `state.json` 保存项目、工作区和 Agent，`timelines/<agentId>.jsonl` 按 Agent 保存时间线。`--home DIR` 或 `ARIES_SERVICE_HOME` 可以指定独立目录。开发版应用会查找同目录的服务程序，也可以通过 `ARIES_SERVICE_DIR` 指定程序所在目录。

## 实验性功能

Mac 和手机上的「设置 › 实验性功能」是独立入口，集中管理 Aries 和智能体的实验。设置保存在宿主的 `config.json` 顶层 `experiments`，连接同一宿主的设备共享。与服务商相关的选项适用于该类 CLI 的所有账号，不改写 CLI 的全局配置。

- **习惯感知建议**（`habitSuggestions`）。默认关闭。开启后，由所选提供商模型（默认自动跟随文本生成模型或选用轻量快模型，走各 CLI 公开的非交互单轮模式且不写会话记录）在后台增量归纳你在历史对话中的重复工作流习惯（保存在 `<home>/habits.json`，权限 `0600`），并在交互式回合结束后结合当前对话与 Git 状态，在输入框上方生成 0–2 条贴合语境的下一步建议。不想要的习惯可在设置页直接删除，删除后模型不会再重复归纳。
- **输入预测**（`promptSuggestions`）。根据当前对话预测用户的下一条消息。Aries 为 Claude Code 保留默认开启的设置。Codex 和 Grok Build 默认关闭，开启后分别用 `thread/sample` 和 Grok 的 ACP 扩展 `_x.ai/suggestPrompt` 请求建议，可能消耗额外额度。Mac 按 Tab、手机点建议即可填入草稿，确认后再发送。CLI 不支持或没有返回建议时，可以照常输入。
- **后台上下文压缩**（`backgroundCompaction`）。默认跟随服务商。明确开启或关闭后，Codex 在支持时使用会话级 `features.async_compaction.enabled`，Grok Build 使用进程级 `GROK_TWO_PASS_COMPACTION`。修改在下次启动或恢复会话时生效。关闭后台压缩后，服务商仍可在上下文接近上限时自动压缩。

## Agent 会话

每个 Agent 是一个比进程活得久的会话。服务按需启动宿主机自己的 CLI，用 CLI 保存的会话 ID 续聊；进程空闲 15 分钟后退出，下一条消息到来时再拉起。

Claude Code 和 Codex 的会话也可以在终端里接着聊（`claude --resume <会话ID>`）。Mac 应用发现 CLI 的会话文件在没有回合运行时变了，等它停写 6 秒后请服务重读（`refresh_agent_request`，同一会话至少间隔 30 秒），服务把终端里新增的消息和处理过程补进时间线。从 Aries 发消息前也会先补一次，再用新进程续聊，让模型知道终端里说过的话；旧进程里还有后台任务时不换。不要两边同时发消息，对话会分叉。

- **Claude Code**：`claude -p` 的双向 stream-json。回复和思考按增量推送，工具调用带输入、输出和 diff；需要授权时，CLI 的 `can_use_tool` 请求变成客户端的审批卡（工具、计划、提问三种）。模式切换、换模型和中断都通过控制请求作用于正在运行的进程，回合进行中发来的消息会并入当前回合。
- **Codex**：`codex app-server` 的 JSON-RPC。一个线程对应一个会话，一条消息对应一个回合；命令执行、文件修改和提问的审批同样变成审批卡。默认模式沿用 `~/.codex/config.toml` 里的审批与沙箱设置，`read-only` 和 `full-access` 模式会覆盖它。
- **Antigravity**：Google 的 Antigravity CLI（`agy acp`，取代个人账号已停用的 Gemini CLI），走 Agent Client Protocol，启动和授权方式照 T3 Code 的做法：
  - 要求 CLI 版本至少 1.5.1、低于 2。
  - 每个提供商有自己的目录（`GEMINI_HOME`，默认 `~/.aries/providers/antigravity/default`，新增账号默认 `~/.aries/providers/antigravity/<名字>`；如果旧版 `~/.aries-antigravity` 已有登录则自动沿用），用 `--gemini-dir` 交给 CLI，并把全局 `~/.gemini` 里的 `AGENTS.md`、`GEMINI.md`、`config/skills`、`antigravity-cli/skills`、`config/skills.json` 软链进该目录（不覆盖目录里已有的文件）。
  - 禁用 CLI 自更新（`AGY_CLI_DISABLE_AUTO_UPDATE=true`），清掉宿主环境里的 `GEMINI_API_KEY`、`GOOGLE_*` 等变量。
  - **Google 个人账号（`oauth-personal`）**：设置 `SSH_CONNECTION` 和 `AGY_ACP_FORCE_FILE_STORAGE=1`，让 `agy` 1.5.x 把登录凭据存进各自目录的 `antigravity-acp/antigravity-oauth-token` 而非全局共用的系统钥匙串；在 Aries 里点击登录时，服务端启动 `agy acp --login`（清掉 `DISPLAY`/`WAYLAND_DISPLAY`），捕获 Google 授权链接并在浏览器打开，用户把 `antigravity.google/oauth-callback` 页面显示的授权码（或完整地址）粘贴回 Aries，随后用 ACP `authenticate` + `session/new` 验证并缓存可用模型列表。
  - **Gemini Enterprise（`oauth-business`）**与密钥/ADC（`gemini-api-key`、`agent-platform`）：不设 `SSH_CONNECTION`，直接走 ACP `authenticate`（Enterprise 走本地回环 OAuth，远程设备支持粘贴回调地址转发）。
  - 支持在设置页退出登录（`provider.logout.request`，调用 ACP 原生 `logout` RPC 并清掉缓存的模型列表和套餐）。
  - 服务不读凭据，也不直接调 Google 的接口。
  - 模型和思考强度取自会话的 `configOptions`。账号能用哪些模型由它的套餐决定（免费套餐只有少数几个）：会话打开时 `_meta.antigravity.tier` 里的套餐名和升级地址缓存在 `antigravity-acp/aries-plan.json`，随提供方列表发出（`plan`），设置页的模型列表上方显示套餐名，可以升级的套餐还显示升级链接。
  - 读取、搜索直接放行，其余按所选模式决定是否弹审批卡。
  - 回合中追加的消息会并入当前回合。
  - 停止时等 CLI 结束回合，15 秒内没结束就结束进程。
- **DeepSeek Harness**（预览）：DeepSeek 的 `dsh`（`dsh --profile acp`，0.3.0-rc.3 及以上，需要 Node.js 24），同样走 Agent Client Protocol：
  - 没装的话可以在“设置 › 编程 Agent”里安装（`npm install -g @deepseek-ai/dsh@latest`，在 macOS 和 Linux 上装进 `~/.local`）。
  - 会话由 `dsh` 存在自己的目录里（`DSH_HOME`，默认 `~/.dsh`），通过协议列出、恢复和关闭。
  - 用 API key 而不是账号登录：在设置页的 DeepSeek Harness 一栏填 Base URL（留空即 `https://api.deepseek.com`）和 API key，存为该提供方的 `DEEPSEEK_BASE_URL` 和 `DEEPSEEK_API_KEY`；也可以用 `dsh web` 存在它自己目录里的 key。服务不读 key，只看环境变量是否设了、目录里有没有凭据文件。
  - 工具运行前不弹审批卡，边界是它自己的文件沙箱（`DSH_PERMISSION_MODE`，进程启动时定下）：默认模式是 `workspace-write`，只读和计划模式是 `read-only`，完全访问是 `danger-full-access`；模型要在沙箱外执行某个操作时才弹审批卡。换到另一种沙箱时，服务在同一会话上重启进程（回合进行中则等回合结束）。
  - 模型和思考强度取自会话的选项，按配置记在 `~/.aries/providers/dsh/models.json`，服务重启后不用先问 `dsh` 就能列出。
  - 不接收宿主的系统指令，Aries 要交代的话（只读、隔离目录、分叉带来的上下文）放在第一条消息开头；记忆、编排和电脑操作的 MCP 照常注入。

### 账号与接口

Agent 用的账号和接口由 CLI 自己决定，也就是它的登录状态和配置文件，与在终端里直接运行 `claude` 或 `codex` 一致。

"设置 › 编程 Agent"可以添加提供方：另一个账号（Claude Code、Codex、Antigravity），或一个 API 接口。每个账号是一个独立的提供方，有自己的配置目录和登录，Aries 不会在账号之间自动切换。

另一个 Codex 账号（有自己的 `CODEX_HOME`）每次启动前，服务把 `~/.codex` 里的 `AGENTS.md` 和 `skills/` 下的每个技能软链进它的目录，和 Antigravity 的做法一样：账号目录里已有同名的不覆盖，`skills/.system` 由 Codex 自己在每个目录里装，`~/.codex` 里删掉的技能，链接也随之去掉。`config.toml`（模型、接口、hooks、MCP、插件和插件带的技能）和登录仍是账号自己的，因为共享 `config.toml` 会把主配置里的 `model_provider` 一起带过去，账号自己的登录就用不上了。

Codex 的登录状态由服务向 `codex app-server` 询问（`account/read`），诊断信息里的 `Auth` 会写明是哪个 ChatGPT 账号和套餐。Codex 账号可以在 Aries 里直接登录，用的是 Codex 自己的登录流程（`account/login/start`，和 T3 Code 一样）：
- 在运行服务的这台 Mac 上，登录页在浏览器里打开，Codex 在本机等待回调；
- 在别的设备上，改用验证码登录：在任意设备上打开登录页，输入显示的验证码。

服务端对应五个请求：`provider.login.start.request` 开始登录，返回登录页地址、验证码或 `codeLogin` 标记；`provider.login.callback.request` 提交 Antigravity 的授权码或远程回调地址；`provider.login.wait.request` 等到登录结束，返回是否成功；`provider.login.cancel.request` 取消登录；`provider.logout.request` 通过 CLI 原生 `logout` 退出登录。同一个提供方同时只进行一次登录，等待超过 15 分钟自动结束。服务不读取凭据，凭据由 Codex 写进该账号的 `CODEX_HOME`，由 Antigravity 写进该账号的 `GEMINI_HOME`。Claude Code 仍然用各自 CLI 的登录命令，在这台 Mac 上可以一键在终端里运行。

服务和桌面应用启动时都会清掉自身环境里的 `ANTHROPIC_*`、`CLAUDE_CODE_*`、`CLAUDE_AGENT_*`、`CODEX_*`，以及 `CLAUDECODE`、`CLAUDE_EFFORT`、`CLAUDE_PID`。这些变量通常来自拉起服务的那个 Agent 会话（比如在某个 Agent 的终端里启动了应用），留着会让新 Agent 走那个会话的网关和令牌。`CLAUDE_CONFIG_DIR` 和 `CODEX_HOME` 会保留。

“添加服务商”里的 API 接口预设（DeepSeek、Z.AI 等）就是这样的提供方：DeepSeek 预设让 Claude Code 走它的 Anthropic 兼容接口（`https://api.deepseek.com/anthropic`），只需填 API key。

要让某个提供商走别的接口，在服务配置里给它写 `env`，例如 `{"providers":{"gateway":{"extends":"claude","env":{"ANTHROPIC_BASE_URL":"…","ANTHROPIC_AUTH_TOKEN":"…"}}}}`。在无界面主机上用 API key 时也是这样配置。

## 从旧服务升级

服务第一次在 `~/.aries/service` 启动时（还没有 `state.json`），会自动把旧服务在 `~/.paseo` 里保存的内容带过来，之后不再重复：

- 项目、工作区、会话（ID、标题、模型、思考强度、权限模式、归档状态和提供商会话 ID），旧服务内部用的会话除外。
- 定时任务和各自的运行记录。到期时间已经过去的任务从现在起重新排期，不会一启动就补跑；发往已有会话的任务会以暂停状态带过来，因为本服务每次运行都新建会话。
- 中继地址，以及基于 Claude Code 或 Codex 的提供商配置。
- 其他空间：`~/.paseo-spaces/<名字>` 对应到 `~/.aries/spaces/<名字>`，并保留各自的监听端口。

旧目录只读不改，退回旧版本时数据仍在。如果旧服务还在运行，会先停掉它，避免它的定时任务和带过来的重复执行。

**聊天记录**不是复制过来的：新旧服务都不保存它，保存它的是 CLI 自己的会话文件。带过来的会话在第一次打开时，按它的会话 ID 读取对应的那一个文件（Claude Code 的 `projects/*/<会话ID>.jsonl`，Codex 的 `sessions/**/rollout-*-<线程ID>.jsonl`）。只读取 Aries 自己记录在案的会话，不会扫描或列出电脑上其他的 Claude Code、Codex 会话。CLI 的会话文件如果已被清理，对应会话仍可继续，只是看不到之前的消息。

其他位置的服务目录（`--home` 指向别处）不会自动带入，可以手动导入一次，目标目录必须为空：

```sh
target/debug/aries-service daemon stop
target/debug/aries-service import "$HOME/.paseo" --home DIR
target/debug/aries-service daemon start
```

## 借给另一台电脑

一台电脑可以只把自己的 Claude Code 借给另一台配对的电脑，处理那边的文件夹。用法见 [README](../README.zh-CN.md#在这台电脑上用另一台电脑)，这里说明两边各管什么。

- **出借的一方**运行 Claude Code，用自己的登录和额度。宿主为每个借出的文件夹建一个空目录 `<home>/borrowed/<id>/<名字>`，会话在里面运行；项目文件不会存到这里，只有对话会提到其中的内容。Claude Code 只带一份固定的自带工具，碰不到这台电脑的文件和命令行，也不加载用户的设置、指令、技能、hook 和 MCP 服务。
- **借用的一方**提供文件夹。智能体通过 `aries_folder` MCP 的六个工具（`folder_list`、`folder_read`、`folder_search`、`folder_write`、`folder_edit`、`folder_run`）操作它，每次调用都传回这一方的桌面应用执行。能不能做、要不要先问用户，都由这一方决定，所以它的 Aries 要开着。
- **出借方能给对方看的**只有对方自己的会话，可用的请求也有固定名单（[`lens.rs`](../crates/aries-service/src/lens.rs)）。这些会话不会出现在出借方自己的列表和历史里。

代码在 [`borrow.rs`](../crates/aries-service/src/borrow.rs)（出借方）和 [`desktop/src/main/borrow/`](../desktop/src/main/borrow)（借用方），端到端测试是 `desktop/e2e/borrow.mjs`。

### 把任务委派给另一台电脑的智能体

`aries delegate --agent-host <名字|ID>`、`orch_delegate` / `orch_route` 的 `agentHost` 把子任务交给一台已配对（「只用智能体」）的电脑。子对话、工作目录、worktree、diff、apply 和清理都在这台电脑；推理和额度在对方。目前只支持 Claude Code。

- **谁拿着配对**：配对和借出文件夹都在桌面端，所以桌面端要开着。它为每个本机服务开一条连接（`peers/serve`），服务要连对方或借出文件夹时向它发 `peers.call`。代码在 [`peers/`](../crates/aries-service/src/peers) 和 [`desk.ts`](../desktop/src/main/borrow/desk.ts)。
- **不会改在本机执行**：名字不对、对方离线、没有可用的 Claude Code 或模型，都直接报错，不留下子对话或 worktree。
- **断线**：任务送达后断线会重连最多 10 次，按时间线游标补上缺的内容，不重发消息。还没送达就连不上、对方会话消失或对方中途重启，这一轮都算失败。
- **权限**：未完全信任的电脑不会以跳过确认的模式开始（也禁止移交或切模式时升到 `Bypass`，且禁止 `outside: true`），命令始终在文件夹沙箱里运行，联网、密钥文件等询问由用户回答；已完全信任的电脑沿用父对话或当前对话的模式——非只读会话（含主对话与受控子任务）在 `Bypass`（完全访问）下命令直接以本机用户身份自由运行（含 `outside: true`），不再逐条弹窗审批；在非 `Bypass` 模式下仍在文件夹沙箱里运行，要出去（`outside: true`）或访问联网、密钥文件仍须用户同意。
- **只读**：由这台电脑执行，写入工具与 `outside: true` 一律拒绝，命令在不能写该文件夹的沙箱里运行，不受 `Bypass` 影响。
- **手动移交与限制**：支持在客户端手动将已有主对话在本机与已配对电脑之间原地移交或开新对话移交（`agent.handoff.request` 拒绝 agent `token`，不做任何自动切模或额度耗尽自动切换）；Git 仓库以外，隔离的子任务只看得到自己的空目录；不支持回退。

端到端测试是 `desktop/e2e/delegate-remote.mjs`。

## 当前覆盖

| 功能 | 原生服务 |
| --- | --- |
| 会话 | Claude Code 和 Codex 的流式回复、工具调用、审批卡（含“始终允许”）、权限模式、换模型与思考强度、用量、回合中追加消息、中断、重启后续聊、时间线分页 |
| 回退与分叉 | 回到某条消息之前：Claude Code 可回退文件、对话或两者；Codex 只能回退对话。把一段对话作为上下文带进新会话 |
| 后台任务 | 列出并停止 Claude Code 在后台运行的命令和子 Agent |
| 导入会话 | 列出 CLI 里尚未加入 Aries 的会话，按需逐个导入；之后在终端里继续的内容会补进来。已归档的对话仍算已加入，永久删除后才重新列出 |
| 子 Agent | Agent 派出的子 Agent 列表、状态，以及各自独立的时间线 |
| 跨提供商元编排（Orchestration v2） | 宿主机托管超精简 `aries mcp-orch` stdio MCP（本仓库的 schema 大小预算为 `<850B`，自动注入支持 MCP 的提供商）。服务端统一维护提供商、模型、能力与配额目录，`targets` 直接读取当前目录，`delegate` 不指定目标时自动选择就绪的不同厂商。Agent 不需要写脚本探测配置。另有本地 UDS（`<home>/aries.sock`）沙箱穿透通道 + `aries delegate/worker/board` CLI；共享黑板（`<home>/boards/<boardId>/`：`board list/read/publish`）；通用隔离引擎 `AccessPolicy::IsolatedDir`（非 Git 目录独立产出目录 + 预览与按文件安全复制；Git 仓库脏树快照基线 Worktree + 可视化 Diff 预览 + 按文件勾选合回 + `git apply --check` 预检与自动 GC）；能力与实时配额感知 Meta-Router（`different_provider` / `different_family` / `preferQuota` / `requireCapabilities` / 显式 `fallback`）；`wakeGroupId` 栅栏、单协作者超时熔断、断路器、整树耗时/费用汇总、Push 与 Live Activity 按协作组聚合 |
| 用户自己的浏览器 | 浏览器是电脑操作（computer use，Cua Driver 的 `cua-driver` MCP）里的一个应用，不再另带 Browser Use 的 MCP 和 `aries-browser` 技能：用户打开电脑操作后，能动手的会话（只读的审查和旁聊除外）用驱动的浏览器工具（`get_browser_state`、`browser_navigate`、`browser_click`、`browser_type`）在用户日常的 Chrome 里自己开标签页干活，带着登录；提示里写明不经同意不替用户登录、发送、删除、购买。Mac 上开了 OpenSkydive 时，可以让网页优先走它（`computerUse.browser: "openskydive"`，设置 › 操作电脑，默认关）：会话多一个 `openskydive` MCP，经辅助功能操作前台的浏览器，Chrome 不再弹“允许调试”；它经 `<home>/openskydive/openskydive` 这个软链接启动，免得 macOS 把它当成 OpenSkydive 应用本身。电脑操作没开的会话没有浏览器工具。旧版本留下的 `<home>/browser-plugin` 和 `<home>/skills/aries-browser` 在服务启动时删除，服务也不再自动安装 uv |
| 斜杠命令 | Claude Code 在该目录下可用的命令、技能和插件命令；Codex 是 Aries 代做的命令加上它的技能（`skills/list`），`/技能名` 按 Codex 的 `$技能名` 发出。列表在服务端最多保留 5 分钟；Codex 没列出技能（报错或超时）的那次不保留，下次打开列表重新问，原因写进服务日志 |
| 项目与工作区 | 注册已有目录、创建本地工作区或 Git worktree、创建 Agent、重命名工作区、置顶、归档与恢复、清除提醒、找回丢失的工作区目录、Agent 归档与历史搜索；永久删除已归档的 Agent（`delete_agents_request`：删掉 Aries 自己的记录、图片和它的子任务，不动 CLI 的会话、项目文件和工作树；Codex 会话同时移出 Codex 的归档） |
| 终端 | 真实 PTY、输入、调节行列数、断线后重放最近 256 KiB、结束终端 |
| 文件 | 目录列表、文本预览、冲突检查、保存、新建、改名、复制、删除，单文件最多 64 MiB 的二进制传输 |
| Git | 状态、分支列表和切换、订阅工作区 diff、提交、推拉、合并到基准分支、stash、提交列表与文件 diff。单个文件超过 2 万行改动或 1 MiB 补丁、整个工作区超过 8 MiB 时，超出的文件只列出增删行数 |
| GitHub | 通过宿主机登录的 `gh` 查看、创建和合并 PR |
| 自动化 | 带时区的 cron 和固定间隔，暂停、恢复、立即执行与运行记录；也可以由集成的触发器或 `aries trigger` 触发；每次运行开一个对话，或只执行一条命令，见[自动化](#自动化) |
| Codex 额度 | 使用宿主机的 `codex app-server` 查询用量窗口、列出额度重置券，按用户选择和请求幂等键兑换 |
| Antigravity、Grok 额度 | 只读本机装了、开着、用账号登录过的：Antigravity 用 `agy usage --json`（1.5.22 起，更早的提示升级），令牌在账号目录里就给 CLI 一个自己的 HOME 和一份副本，令牌在系统钥匙串里就只给自带的那个 Antigravity 用本人的 HOME 问（钥匙串各账号共用）；Grok 用 `grok usage --json`，说不出时问 ACP 的 `_x.ai/billing`。读到的保留 60 秒 |
| 听写 | `speech/…`：客户端边录边传 16 kHz 单声道 PCM（`speech/start` → 多次 `speech/audio` → `speech/finish`，或 `speech/abort`），宿主每识别出一段就推一条 `speech/text`，说话人一停顿就出字，结束时只剩最后一段要等；正在说的那一段，本机模型每约 0.3 秒把目前听到的推一条 `speech/partial`（临时文字，客户端灰色显示，被下一条或该段的 `speech/text` 取代；模型慢时自动降频，不会落后于说话）。引擎由客户端选：**本机模型**（sherpa-onnx 静态链接进服务，但模型跑在单独的 `aries-service speech-worker` 子进程里，听写开始时启动，最后一次听写 1 分钟后退出，内存整块归还，服务本身不变大；Silero VAD 按停顿切段，每段不超过 20 秒；模型不随应用发布，用到时从 sherpa-onnx 的 release 下载到 `<home>/models/speech/`：SenseVoice Small（int8，约 163 MB，听写时约 0.6 GB 内存）和 Qwen3-ASR 0.6B（int8，约 879 MB，约 1.7 GB 内存，中英混说更准、更慢，支持词汇热词）；`ARIES_SPEECH_MODELS_URL` 可换成镜像），或**云端**（`cloud`：任何兼容 OpenAI `/audio/transcriptions` 的服务，地址、密钥、模型由用户用 `speech/configure` 设置，存在 `<home>/speech.json`，密钥不回传给客户端；结束时整段录音发过去）。`terms`（逗号分隔的词汇）作为云端的 prompt 和 Qwen3-ASR 的热词。同一时间只有一场听写。手动试模型：`ARIES_SPEECH_TEST_HOME=… ARIES_SPEECH_TEST_WAV=a.wav cargo test -p aries-service --release speech::worker::tried -- --ignored --nocapture` |

宿主功能以 Aries 的实际工作流为准。[客户端协议清单](parity.md) 用于查询协议覆盖情况。服务随应用发布，设置里的“重启”和“更新”都是让它重新启动。提供商诊断给出 CLI 的路径、版本、配置目录和默认模型。其他提供商、提供商功能开关、工作区脚本和 Claude 额度重置按实际需求排期。

会话集成测试使用说同一协议的模拟 CLI。另有两项测试驱动宿主机上真实的 Claude Code 和 Codex，会消耗账号额度，默认不运行：

```sh
cargo test -p aries-service --test it session::live_ -- --ignored --test-threads 1
```

客户端发送消息时沿用 Paseo 的 `messageId`，宿主借鉴 T3 Code 的命令回执，返回消息 ID 和这条消息在时间线里的序号 `seq`。在同一会话中，即使连接断开或宿主重启，用同一 ID 重发也会得到原回执，模型只收到一次调用。客户端应在第一次发送前生成 ID，并在重试时复用它。

## 自动化

客户端里的「自动化」（原来的定时任务）由两部分组成：什么时候开始，和开始后做什么。

**做什么**有两种：

- **开对话**：用任务的提示词启动一个 Agent，适合需要判断的事。
- **运行命令**（`command`）：在项目目录里用 `sh -c` 执行一条命令，不启动 Agent，不消耗模型。输出的末尾 4000 个字符记在运行记录里，退出码非零记为失败，最长运行 10 分钟。命令拿到的环境变量和回话脚本一样（`ARIES_EVENT_ID`、`ARIES_VAR_<NAME>` 等），事件的内容只通过环境变量传入，不会拼进命令里。

`dailyLimit` 限制一条自动化每天（按这台电脑的日期）最多开始多少次运行，不管是到点、探测到事件还是 `aries trigger`：到点的那次直接跳过，探测到的事件留到第二天探测时还在的话再处理，`aries trigger` 被拒绝。手动点「立即运行」不受限制。

开对话的自动化支持可选的 `orchestration` 编排策略（`{"allowOrchestration": true, "maxDepth": 2, "maxWorkers": 4, "workerTimeoutSecs": 600, "runTimeoutSecs": ...}`）：默认开启受控跨提供商 `aries_orch` 编排（默认最大深度 2、最多 4 个子任务、单子任务超时上限 600 秒）；设为 `allowOrchestration: false` 会关闭编排并禁止向该自动化 Agent 注入 MCP/技能。自动化运行在等待回传型子任务收敛期间保持运行态，运行取消、失败、超时或结束时自动清理所有仍在运行的受监管子任务，不留孤儿进程。

没有 `cadence` 的自动化不会自己运行，只等 `aries trigger` 或手动运行。

### 事件触发

自动化除了到点运行，还可以在有事发生时运行。服务不关心事件从哪来、回话发到哪去，这两件事各由一个脚本负责，脚本在任务的项目目录里用 `sh -c` 执行，30 秒超时。

**探测脚本**（`probe`）。到了任务的时间，服务运行探测脚本而不是直接开对话。脚本每输出一行 JSON 就是一个事件：

```json
{"id":"om_abc","vars":{"url":"https://github.com/acme/app/pull/12","sender":"张三"}}
```

- 同一个 `id` 只触发一次，服务为每个任务记住最近 500 个，所以脚本可以不存状态，每次输出最近一段时间的全部结果。
- `vars` 填进提示词里的 `{{url}}`、`{{sender}}`，`{{id}}` 是事件的 id。
- 任务启用后的第一次探测只记下已有的事件，不触发；暂停后恢复也一样。点“立即运行”会马上探测并触发没见过的事件。
- 同一个任务同时最多跑 2 个事件（`concurrency`），超出的留给下一次探测。
- 输出里有不是 JSON 的行、缺 `id`、退出码非零或超时都算失败，原因显示在任务上；失败不会暂停任务：下次探测往后推（1 分钟起，每次翻倍，最多 15 分钟，不早于原本的节奏），成功一次就回到原来的节奏。

**命令触发**。任何程序都可以让一个任务运行一次，任务按 id 或名字指定：

```sh
aries trigger "PR 值守" --id om_abc --var url=https://github.com/acme/app/pull/12
```

**回话脚本**（`reply`）。事件触发的对话里，Agent 的 `PATH` 上有 `aries`，环境里有这次运行的令牌，它可以对触发它的那个事件回话：

```sh
aries reply "已评论"
aries react DONE
```

服务把这些交给回话脚本，并在运行的几个节点自己调用它。脚本从环境变量读取：

| 变量 | 内容 |
|---|---|
| `ARIES_ACTION` | `ack`（已接手）、`reply`、`react`、`done`（结束，`ARIES_TEXT` 是 Agent 最后一条回复）、`failed`（失败，`ARIES_TEXT` 是原因） |
| `ARIES_TEXT` | 回复的文字或表情名 |
| `ARIES_EVENT_ID`、`ARIES_EVENT` | 事件的 id，和整个事件的 JSON |
| `ARIES_VAR_<NAME>` | 事件的每个 `vars`，名字转成大写 |

令牌只对应它自己那次运行，Agent 拿不到回话脚本用的凭据。没有回话脚本时，回话只记在运行记录里。`aries` 是 `<服务目录>/bin/aries`，指向服务自己的程序；提供商配置里的 `env` 如果改了 `PATH`，要把这个目录带上。Codex 的沙箱禁止联网时，`aries` 连不上服务。

### 集成与插件

自动化之外有两样可以安装和分享的东西，各管一件事：

| | 是什么 | 清单文件 |
|---|---|---|
| **集成** | 连上一个平台：授权、能调用的命令、能盯着的事（触发器）。不关心拿来做什么 | `.aries-plugin/integration.json` |
| **插件** | 别人做好的自动化，打包起来分享：提示词、用哪个集成的触发器、怎么回话、有哪些选项。可以自带集成、技能和 MCP 服务 | `.aries-plugin/plugin.json` |
| **自动化** | 用户自己的、正在跑的任务。记着启动它的触发器；用插件建的还记着是插件的哪一条 | 存在服务的状态里 |

一个文件夹的 `.aries-plugin/` 里放哪份清单，它就是哪一种。两种的 id 共用一个名字空间。

清单的位置和内容的组织方式跟 Claude Code、Codex 的插件一致：清单在一个点开头的文件夹里（它们是 `.claude-plugin/`、`.codex-plugin/`），只写元数据和自己的设置；内容靠文件夹约定，放在那里就算，不用在清单里登记。技能（`skills/`）和 MCP 服务（`.mcp.json`）直接用它们的格式，所以同一个文件夹可以同时是三家的插件。Aries 多出来的是它们没有的两样：触发器（归集成）和自动化（归插件）。

两种清单都可以写 `interface`（字段名沿用 Codex）：`brandColor` 是 `#rrggbb` 的品牌色，`logo` 是文件夹里一张图片的路径（png、jpg、webp 或 gif，不超过 256 KB）。卡片上有图片就显示图片，否则在品牌色上显示名字的首字。清单没写 `name`、`description` 时用 `displayName`、`shortDescription`。

**集成的清单**：

```json
{
  "id": "github",
  "name": "GitHub",
  "description": "…",
  "params": [
    {"name": "token", "label": "访问令牌", "secret": true}
  ],
  "setup": "./watch login",
  "status": "./watch status",
  "use": "./watch use",
  "triggers": [
    {
      "id": "review-requested",
      "label": "有人请求我 review",
      "description": "GitHub 上有人把你设为 PR 的 reviewer 时",
      "probe": "./watch probe",
      "everyMs": 120000,
      "params": [
        {"name": "repos", "type": "multi", "label": "只处理这些仓库", "optionsFrom": "./watch repos", "optional": true}
      ]
    }
  ]
}
```

- `triggers` 是集成盯着的事，每项有 `id`、给人看的 `label` 和背后的 `probe`（就是上面「事件触发」里的探测脚本，可带 `everyMs`）。客户端新建自动化时按名字列出来供选择，用户不用看脚本。触发器还可以带 `reply`：自动化自己没有回话方式时，由它回给引发事件的人。
- `use` 是集成提供给别人的命令。插件的脚本、自动化里的 Agent 用 `aries use <id> <参数…>` 调用，由服务以这个集成的身份运行，凭据不外传。
- `setup` 是装好后要运行一次的命令，比如登录；在客户端的「集成」页里点按钮时由服务运行，没有终端，所以它要自己打开浏览器并等到完成。`setupLabel` 是按钮上的字。`status` 是一条命令，用一行字说明现在是谁的账号，还没设置好时失败。
- 脚本用退出码说明「肯定没做成，而且重试有用」：`75` 是现在不方便、过会儿再试（电脑还在睡眠中）；`77` 是登录过、但登录已经失效。`status` 和 `use` 都可以用 `77`：卡片上显示「登录已失效，需要重新授权」，`use` 第一次遇到时还会通知桌面端和配对的手机一次，直到重新登录。
- 回话脚本（`reply`）以 `75` 或 `77` 退出时，服务把这条回复存在运行记录里，之后自动补发：1 分钟后开始重试，间隔逐渐拉长到 5 分钟，重新授权后立刻补发，同一条自动化的按先后顺序发，超过 7 天放弃。这时 `aries reply` 会说明已经存下、不用再发。其他失败（包括超时）不重试，因为消息可能已经送到了。
- `usage` 是一条读 Agent 套餐余量的命令，集成和插件都可以有：打印一行 JSON，`{"providers":[…]}`，每一项和服务自己读的 Claude、Codex、Antigravity、Grok 一样（`providerId`、`displayName`、`planLabel`、`windows`，窗口里是 `id`、`label`、`usedPct` 或 `remainingPct`、`resetsAt`，读不到时带 `error`）。客户端查用量（`provider.usage.list.request`）时，服务运行每个在用的包的这条命令，把结果并进去；失败或打印了别的，就当没有。
- `"optional": true`：随 Aries 自带、但一开始收起的包，用户在「集成」页里加上才有（加上以后和别的自带包一样，可以关掉、可以再收起）。

**插件的清单**（`.aries-plugin/plugin.json`）只有元数据和它自己的设置：

```json
{
  "id": "github-pr-watch",
  "name": "GitHub PR 值守",
  "description": "…",
  "version": "0.6.0",
  "requires": ["github", "feishu"],
  "use": "./notify use",
  "interface": {"brandColor": "#1f883d"},
  "params": [
    {"name": "people", "label": "GitHub 账号对应的飞书账号", "optional": true}
  ]
}
```

内容按文件夹放：

```
github-pr-watch/
  .aries-plugin/plugin.json
  automations/review/automation.json   每条自动化一个文件夹，文件夹名就是它的 id
  automations/review/prompt.md
  skills/pair-feishu-account/SKILL.md  技能
  .mcp.json                            MCP 服务（可选）
  integrations/<id>/                   自带的集成（可选）
  notify                               脚本
```

**一条自动化**（`automations/<id>/automation.json`）：

```json
{
  "category": "review",
  "trigger": "github/review-requested",
  "reply": "./notify reply",
  "modeId": "auto",
  "concurrency": 2,
  "params": [
    {"name": "approve", "var": "rule", "type": "switch", "label": "没有阻塞问题时直接 approve", "value": false,
     "prompt": {"yes": "没有阻塞问题就 approve…", "no": "只评论，不要 approve…"}}
  ]
}
```

- `automations/` 下每个带 `automation.json` 的文件夹是一条自动化，可以有几条，按文件夹名排序。提示词是同一文件夹里的 `prompt.md`；也可以用 `prompt` 指定那个文件夹里的另一个文件，或直接写提示词本身。
- `trigger` 写成 `集成 id/触发器 id`，不写就是按时间运行。`reply` 是回话脚本，和插件的其他命令一样在插件自己的文件夹里执行，所以脚本放在自动化文件夹里时写 `automations/<id>/脚本名`。`modeId`、`concurrency` 是建议值。`category` 是 `review` 时归在「代码审查」下，其余归在「维护」下。`name`、`description` 不写就用插件的。
- 插件文件夹里的 `skills/<名字>/SKILL.md` 是它带的技能，写法和 Claude Code 的技能一样（文件开头写 `name` 和 `description`）。`.mcp.json` 是它带的 MCP 服务，也是 Claude Code 的写法（`{"mcpServers": {…}}`）。用这个插件建的自动化启动 Claude Code 时，服务把两样一起交给它（`claude --plugin-dir`）：插件文件夹本身已经有 `.claude-plugin/plugin.json` 时原样交过去，否则在 `plugin-data/<id>/claude-plugin` 里现做一个，`.mcp.json` 里的 `${CLAUDE_PLUGIN_ROOT}` 换成插件自己的文件夹。别的 Agent 没有这个入口：技能在提示词后面列出文件位置让它用到时去读，MCP 服务目前只交给 Claude Code。
- `requires` 列出它依赖的集成（触发器所属的集成会自动算进去）。客户端在插件卡片上显示每个依赖有没有安装、设置好没有。
- 插件文件夹里的 `integrations/<id>/` 如果有 `.aries-plugin/integration.json`，就是它自带的集成：插件在它就在，插件关掉它也关掉，随插件一起卸载。本机已经单独装了同 id 的集成时，用单独装的那个。
- 插件没有登录这一步（`setup`、`status`、`triggers` 都是集成的），写了会报错并说明该放在哪。

**参数**。两种清单都可以要参数，写在哪里决定它归谁：

- 清单顶层的 `params` 是集成或插件自己的设置，填一次，在各自的页面里填。只传这几个值时可以用一行文字：`aries plugin export <id>` 输出一行以 `aries-integration:` 开头的文字，里面有 id 和每个参数的值，**包括密钥**；对方 `aries plugin import <那一行>`，或在「集成」页的添加框里粘贴。整套交给别人用下面的文件。
- 触发器的 `params` 和插件自动化的 `params` 由每条自动化各自保存（分别在自动化的 `triggerOptions` 和 `options` 里），客户端在自动化编辑器的触发器下面显示它们。
- 每项可以有 `type`：`text`（默认）、`switch`（开是 `yes`，关是 `no`）、`multi`（多选，值用逗号连接）。多选的选项写在 `options` 里，或由 `optionsFrom` 指定的命令输出，每行一个，可以是文字或 `{"value","label","hint"}`。
- 脚本通过 `ARIES_PARAM_<NAME>` 拿到参数。探测脚本拿到的是集成自己的参数加这条自动化给触发器填的；回话脚本拿到的是插件自己的参数加这条自动化给插件填的。两边互相看不到。
- 插件自动化的参数可以用在提示词里：`{{名字}}` 会换成它的值。写了 `"prompt": {"yes": "…", "no": "…"}` 时换成这个值对应的那段话；写了 `var` 时提示词里用 `{{var 的值}}` 引用。事件带的同名变量优先。
- 触发器的参数也一样可以用在提示词里。写了 `"prompt"` 的，自动化的提示词里没有引用它时，选中的那段话接在提示词后面（那段话是空的就不接）：触发器上的提示词是用户自己写的，可能写在有这个参数之前。GitHub 触发器「仓库里有新 issue」的「自动合并风险不高的修复」（`merge`，提示词里叫 `{{merging}}`）就是这样，默认关闭。
- 脚本另外拿到 `ARIES_PLUGIN_DIR`（自己的文件夹）、`ARIES_PLUGIN_DATA`（自己存东西的地方，`<服务目录>/plugin-data/<id>`，更新不会动它）和 `ARIES_PROJECT_DIR`（任务的项目目录）。

连接、填参数、授权在客户端侧边栏的 **集成** 页里完成，插件在 **插件** 页；新建自动化在 **自动化** 页，可以从插件带来的模板开始，也可以自己选一个集成的触发器、写自己的提示词。Aries 的终端里也有同样的命令，两种都用 `aries plugin`（`aries integration` 是同一个命令）：

```sh
aries plugin add <git 地址或本机文件夹>   # git 地址克隆一份；本机文件夹是链接，改了立即生效
aries plugin setup <id> [参数]            # 运行集成的 setup
aries plugin set <id> name=value          # 填它自己的参数
aries plugin update <id>                  # git 安装的拉取更新
aries plugin list                         # 每行：id、是集成还是插件、名字、说明
aries plugin remove <id>                  # 还有自动化在用时拒绝
aries plugin pack <id> [文件]             # 存成一个 .aries 文件；--no-secrets 不带密钥，--no-settings 不带设置
aries plugin add <文件.aries>            # 从这样的文件添加：先列出里面有什么，再安装
```

**存成文件交给别人**。Aries 没有可以安装插件的服务器，也没有官方应用可以授权，所以配好的东西靠一个文件传：卡片上的「存为文件用于分享」（或 `aries plugin pack`）生成一个 `.aries` 文件，对方在「集成」或「插件」页点「选择文件…」（或 `aries plugin add`）。文件是一个 gzip 压缩的 tar：

- `aries.json`：里面有什么。这个文件是关于哪个包的、它依赖的每个包、每个包的设置、一条配好的自动化（可选）。
- `packages/<id>/…`：每个不是随 Aries 自带的包的整个文件夹（不含 `.git`）。自带的包只记名字，不打包。插件自带的集成在插件的文件夹里，跟着一起走。

设置是每个包在这台电脑上填过的值，可以全带、不带密钥、或都不带。个人的登录（每个包在 `plugin-data/<id>` 里存的东西）永远不在文件里，对方导入后自己授权一次。自动化带的是名字、提示词、触发器和各项选项、运行时间；在哪个项目里跑、用哪个模型是对方电脑上的事，不在文件里。

导入分两步，因为包会在那台电脑上运行脚本：先读（`plugin/unpack`），服务把文件解到 `plugins/.handed-<token>/` 这个不会运行任何东西的地方，回一份清单：会安装哪些包、哪些会替换已有的、会填哪些设置（只有名字，没有值）、带不带自动化；客户端把这份清单给人看过，确认后才安装（`plugin/install`）：包放到 `plugins/<id>`（同 id 的被替换，它存的东西留着）、填好设置、打开开关。带了自动化时客户端打开一张填好的新建表单，选好项目点创建才真正建出来。读了没装的，一小时后清掉。

文件是别人给的，所以里面的每个路径都要检查：只能是 `aries.json` 或 `packages/<合法 id>/` 下的普通文件，不能有 `..`、绝对路径、链接、`.git`；解出来的总大小（64 MB）和文件数（4000）有上限，文件本身不超过 8 MB。不符合的整个拒绝，不留下任何东西。文件里的密钥是明文，只发给信任的人。

仓库的 `plugins/` 目录下是随 Aries 自带的：集成 GitHub、飞书，插件 GitHub PR 值守。打包时放到服务程序旁边的 `plugins` 文件夹，不用安装也不能卸载；开发时用 `ARIES_BUNDLED_PLUGINS` 指向这个目录。装一个同 id 的包会替换自带的那个。

自动化只记下集成、触发器、插件和它是插件的哪一条的 id，脚本每次运行时从它们的文件夹里读，所以更新后下一次探测就用新的脚本。提示词在创建时从插件抄一份，之后是这条自动化自己的，可以随意改。安装集成或插件就是允许它的脚本在这台电脑上运行，只安装信任的来源。

早先的版本里只有「插件」一种，一条自动化记的是 `plugin` 和 `pluginTrigger`。服务启动时会把这样的自动化改成新的写法：原来的那个包现在是集成，它的触发器照旧启动这条自动化；如果有插件的自动化用的正是这个触发器，就认它作来源，原来填的选项分到各自该在的地方。旧写法读不出来，列表里会说明该怎么改：清单还放在旧名字的文件夹里的（`.sophon-plugin/`）、插件清单里带 `triggers`、`automation` 或 `setup` 的、自动化还列在清单的 `automations` 里的。
