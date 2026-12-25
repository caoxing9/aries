<p align="center">
  <img src="assets/app-icon/icon-macos-1024.png" width="128" alt="Aries 图标">
</p>

<h1 align="center">Aries · 白羊</h1>

<p align="center">
  一个大脑，所有设备：在 Mac、iPhone 和 Android 上指挥你的 AI 智能体。
</p>

<p align="center">
  <a href="https://github.com/caoxing9/aries/actions/workflows/ci.yml"><img src="https://github.com/caoxing9/aries/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/caoxing9/aries/releases/latest"><img src="https://img.shields.io/github/v/release/caoxing9/aries" alt="Release"></a>
  <a href="https://caoxing9.github.io/aries/docs/zh/">文档</a> · <a href="README.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/caoxing9/aries/releases/latest"><img src="https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD_Mac_%E7%89%88-000000?style=for-the-badge&logo=apple&logoColor=white" alt="下载 Mac 版"></a>
  <a href="https://apps.apple.com/app/aries-ai-agents/id6843902835"><img src="docs/badges/app-store-zh.svg" height="40" alt="从 App Store 下载"></a>
</p>

<p align="center">
  <sub>支持 iPhone 和 iPad · 抢先体验新版本或在中国大陆安装：<a href="https://testflight.apple.com/join/tBunR8gu">TestFlight 公测</a></sub>
</p>

---

<img src="docs/screenshots/conversation-light.webp" alt="Aries 里智能体完成的一轮：计划、改动和测试结果在回复旁边，右侧「改动」面板里是它留下的 diff；前面是 iPhone 上的同一个对话">

Aries 通过自带的 Rust 服务运行电脑上的 Claude Code、Codex、Gemini CLI、Antigravity、Grok Build 和 DeepSeek Harness。你可以
在 Mac 或手机上启动智能体、跟进进度、审查改动、回答它们的提问，所有设备连的都是同一个守护进程。
服务用 Rust 编写（[`crates/aries-service/`](crates/aries-service)），Mac 应用用 Electron 和 React 编写（[`desktop/`](desktop/README.md)），手机应用（iPhone 和 Android）用 Expo 和 React Native 编写（[`mobile/`](mobile/README.md)），两端共用的代码在 [`packages/`](packages)。

> **名字的由来。** Aries 是白羊座：黄道十二宫的第一宫，火象星座。春分点也叫「白羊点」（♈），是天球坐标的原点，
> 每一颗星的位置都从这里量起。图标是白羊的一对角，两笔从同一处起，智能体干活时它会慢慢长出来。
> 设置里还能换成别的，比如用霓虹画成的星辰魔法阵「霓虹」，和用白羊的火焰画成的「余烬」。

## 在这台电脑上，用另一台电脑

登录了 Claude 的，或者性能更好的，往往不是你手边这台。把两台电脑配对，再选你要用对方的什么。**不需要在同一个网络**：局域网内直连，在别处走点对点或中继，端到端加密。两台都要开着 Aries。

| | **借用 Claude** | **远程操作** |
|---|---|---|
| 适合 | 这台电脑没登录 Claude，甚至没装 | 项目本来就在另一台电脑上 |
| Claude Code 在哪运行 | 另一台电脑，用它的登录和额度 | 另一台电脑，那边的其他智能体也能用 |
| 文件和命令 | **在这台**，你选的文件夹里 | 在另一台 |
| 对话 | 在这台电脑的项目里 | 在另一台，和这台的对话一起列在侧边栏 |

<img src="docs/screenshots/borrow-light.webp" alt="在这台 Mac 的项目里新建对话，正在选用谁的智能体：这台电脑的，或 Studio Mac 的">

**借用 Claude 的步骤**

1. 在侧边栏顶部的菜单里选「添加主机… › 借用 Claude」，再选附近的电脑。不在身边的，粘贴它的链接：在那台电脑上打开「设置 › 连接 › 配对设备 › 只用这台 Mac 的 Claude」。
2. 在这台电脑的项目里新建对话，在输入框下方选用谁的智能体。

智能体只能通过这台电脑的 Aries 干活：在这个文件夹里读写文件、运行命令，看不到另一台电脑的文件、项目和对话。它读到的内容会发到另一台电脑，再由那边发给 Claude。命令在限定于这个文件夹的沙箱里运行；要联网、用你的 git 登录，或读取 `.env` 这类文件时，会先问你。

> 在对话框里配对的电脑默认**完全信任**：用它的智能体新建的对话默认「跳过确认」，命令会在沙箱外、直接以你的身份运行，什么都不问。换成其他模式，则每次都会先问你。如果不是你自己的电脑，请在「设置 › 连接」里关闭。

目前只支持 Mac 之间借用，而且只能借 Claude Code；附件只支持图片。想收回某个文件夹，在「设置 › 连接」里点「停止访问」。

## 功能

- **项目与工作区**：本地文件夹或 git worktree，新建分支；置顶、重命名、归档
- **智能体即标签页**：一个工作区多个智能体；切换模型、模式和思考深度；斜杠命令、`@` 引用文件、图片附件；排队、插话或打断
- **实时时间线**：流式输出、工具调用、计划、权限与提问卡片、子智能体、后台任务，支持回退和分叉
- **多个智能体协作**：一个对话把工作分给其他服务商的智能体（Claude、Codex、Gemini、Antigravity、Grok、DeepSeek），各自在独立的 worktree 上完成，再交给别的模型审查；整个过程折叠成一行，点开即可查看每个子任务
- **代码审查**：改动列表、并排/统一 diff、逐行评论发回给智能体；提交记录；提交、推送、拉取、合并、贮藏；创建和合并 PR 并查看检查状态
- **终端与文件**：像 VS Code 一样的底部终端面板（⌃` 或 ⌘J）、文件树和编辑器；工作区里的任意文件都能下载到当前设备：Mac 上弹出保存面板，iPhone 上存进「文件」App 里的 Aries 文件夹，局域网和中继都能用
- **自动化、历史与用量**：到点或有事发生时开对话或运行命令，可安装别人分享的插件；已归档的智能体、各服务商的用量窗口
- **另一台电脑**：借它的 Claude 处理这台电脑的文件夹，或在这里操作它的项目，不需要在同一个网络，见[用法](#在这台电脑上用另一台电脑)
- **随处可用**：扫码配对 iPhone；局域网直连，在其他地方点对点直连（iroh 打洞）或通过中继连接，端到端加密（Noise）
- **键盘优先**：命令面板（⌘K）和快捷键，在输入框里打字时也能用；智能体需要你时发送桌面通知；Mac 的刘海处、iPhone 的灵动岛和锁屏上也能看到智能体的进展
- **语音输入**：对着输入框说话，可用 macOS 自带听写、服务在 Mac 上运行的语音模型，或你自己的云端服务
- **自动更新**：有新版本时侧边栏会出现更新按钮

每项功能怎么用，见[使用文档](https://caoxing9.github.io/aries/docs/zh/)。宿主服务的支持范围见[服务指南](docs/native-service.md)，Mac 应用的功能见 [`desktop/README.md`](desktop/README.md)。

### 截图

**手机上。** iPhone 版（[App Store](https://apps.apple.com/app/aries-ai-agents/id6843902835) 下载）扫码或在同一个 Wi-Fi 下直接和 Mac 配对：所有对话、改动和审批，走到哪儿都能处理。

<img src="docs/screenshots/nearby-light.webp" alt="添加主机：同一网络里找到四台 Mac，其中一台已配对；旁边是通过局域网连着这台 Mac 的 iPhone">

**刘海灵动岛，还有手机。** 智能体的进展就在屏幕顶部：在这里直接批准，或点开对话。iPhone 上也会收到同一条审批。

<img src="docs/screenshots/island-light.webp" alt="刘海处展开的灵动岛：一个对话在等审批，两个在运行，一个已完成，下方是各服务商剩余用量">

**多个智能体协作。** Codex 写索引、Grok 写页面，各自在独立的 worktree 上；完成后交给 Codex 和 Claude 审查。

<img src="docs/screenshots/orchestration-light.webp" alt="一个对话把工作分给 Codex 和 Grok，再请 Codex 和 Claude 审查；右侧打开了其中一个子任务">

**代码审查。** 逐个查看改动，并排或单栏；在某一行评论，会发回给智能体。

<img src="docs/screenshots/review-light.webp" alt="工作区的全部改动并排显示，下方可以直接问智能体">

**⌘K。** 任意对话、项目、自动化或操作。

<img src="docs/screenshots/palette-light.webp" alt="对话上方的命令面板">

**共享记忆。** 所有智能体共用一份记忆，不管是哪家的：你的习惯、每个项目要注意的事。智能体会查询和写入；子任务提出的记忆等你确认。

<img src="docs/screenshots/memory-light.webp" alt="设置 › 记忆：所有智能体记得的关于你和各项目的事，还有一条子任务提出、等你确认的记忆">

**技能与 MCP。** 一个智能体有的，所有智能体都能有：Aries 按各自的格式写进它们自己的配置文件。

<img src="docs/screenshots/skills-light.webp" alt="设置 › 技能：每个智能体有哪些技能、哪些已共享给所有智能体、各用了多少">

<img src="docs/screenshots/mcp-light.webp" alt="设置 › MCP：每个智能体有哪些 MCP 服务，哪些还没共享给所有智能体">

**1Password。** API 密钥以 1Password 引用的形式保存，智能体启动时读取；只告诉智能体变量名，从不暴露值。

<img src="docs/screenshots/secrets-light.webp" alt="设置 › 环境：以 1Password 引用保存的密钥，以及 Aries 读取它们的方式">

**语音输入。** macOS 自带听写，或在 Mac 上运行的语音模型；手机说话也由 Mac 识别。

<img src="docs/screenshots/voice-light.webp" alt="设置 › 听写：macOS 听写、两个可在 Mac 上运行的语音模型，或云端服务">

<details>
<summary>深色模式</summary>

<img src="docs/screenshots/conversation-dark.webp" alt="Aries 里智能体完成的一轮：计划、改动和测试结果在回复旁边，右侧「改动」面板里是它留下的 diff">

<img src="docs/screenshots/borrow-dark.webp" alt="在这台 Mac 的项目里新建对话，正在选用谁的智能体：这台电脑的，或 Studio Mac 的">

<img src="docs/screenshots/nearby-dark.webp" alt="添加主机：同一网络里找到四台 Mac，其中一台已配对；旁边是通过局域网连着这台 Mac 的 iPhone">

<img src="docs/screenshots/island-dark.webp" alt="刘海处展开的灵动岛：一个对话在等审批，两个在运行，一个已完成，下方是各服务商剩余用量">

<img src="docs/screenshots/orchestration-dark.webp" alt="一个对话把工作分给 Codex 和 Grok，再请 Codex 和 Claude 审查；右侧打开了其中一个子任务">

<img src="docs/screenshots/review-dark.webp" alt="工作区的全部改动并排显示，下方可以直接问智能体">

<img src="docs/screenshots/palette-dark.webp" alt="对话上方的命令面板">

<img src="docs/screenshots/memory-dark.webp" alt="设置 › 记忆（深色）">

<img src="docs/screenshots/skills-dark.webp" alt="设置 › 技能（深色）">

<img src="docs/screenshots/mcp-dark.webp" alt="设置 › MCP（深色）">

<img src="docs/screenshots/secrets-dark.webp" alt="设置 › 环境（深色）">

<img src="docs/screenshots/voice-dark.webp" alt="设置 › 听写（深色）">

</details>

## 安装

macOS 应用包自带 `aries-service`，按需启动。源码开发时先运行 `cargo build -p aries-service`，在存放代码的电脑上安装并登录要使用的 Agent CLI。智能体使用 CLI 自己的登录和配置，和在终端里直接运行 `claude`、`codex` 一致。

使用 Grok Build 时，在宿主机上安装 [Grok Build 2.x CLI](https://docs.grok.com/build/overview) 并运行 `grok login`。Aries 通过 `grok acp` 启动会话。仍在使用 1.x 的宿主机可按[官方指南](https://docs.grok.com/build/whats-new)升级。

使用 DeepSeek Harness（预览）时，可以在「设置 › 编程 Agent」里一键安装，也可以自己用 `npm install -g @deepseek-ai/dsh` 安装（0.3.0-rc.3 及以上，需要 Node.js 24），然后在「设置 › 编程 Agent」的 DeepSeek Harness 一栏里填写 Base URL（留空即 DeepSeek 官方接口）和 API key。Aries 通过 `dsh --profile acp` 启动会话。它在自己的文件沙箱里运行，只有要越出沙箱时才会请求确认；三种模式分别是只在项目内写入、只读、完全访问（没有沙箱）。

DeepSeek 的模型也可以跑在 Claude Code 里：「设置 › 编程 Agent › 添加服务商」的 API 接口里有 DeepSeek 预设（它的 Anthropic 兼容接口 `https://api.deepseek.com/anthropic`），填上 API key 即可。

Gemini CLI（`gemini`）和 Antigravity CLI（`agy`，1.5.1 及以上、低于 2）都通过 Agent Client Protocol 接入。没装的话，可以在「设置 › 编程 Agent」里一键安装（Gemini CLI 走 npm，需要 Node.js 20 或更高版本）。Antigravity 也在同一页登录：Aries 在浏览器里打开 Google 授权页，把页面显示的授权码粘贴回 Aries 即可。

### 会话存在哪里？

项目、工作区和对话时间线保存在运行 `aries-service` 的 Mac 上。iPhone 显示当前所选宿主的会话。切换宿主后，侧边栏会显示另一份列表；切回原宿主即可继续查看原来的对话。局域网直连和中继只是到达同一宿主的两条路径。

| 宿主 | Mac 上的数据目录 |
|---|---|
| 使用 Paseo 的旧版 | `~/.paseo/` |
| Rust 服务 | 默认 `~/.aries/service/` |
| 单独安装的本地测试版 | 可用 `ARIES_SERVICE_HOME` 指定独立目录，例如 `~/.aries-beta/service/` |

**从 Paseo 迁移。** 先保留旧目录，再将项目、工作区和会话 ID 导入空的目标服务。提供商的本地会话仍在时，可以接着聊。迁移前的逐条消息和定时任务仍需通过旧宿主查看。[导入步骤](docs/native-service.md#导入旧数据)

### macOS（13 Ventura 及以上，Apple 芯片或 Intel）

**Homebrew**

```sh
brew tap caoxing9/aries https://github.com/caoxing9/aries
brew trust --cask caoxing9/aries/aries
brew install --cask aries
```

Homebrew 默认不加载第三方 tap 里的 cask，要先信任它，也就是第二行。如果提示没有 `trust` 命令，先运行 `brew update`。

**一行命令**

```sh
curl -fsSL https://raw.githubusercontent.com/caoxing9/aries/main/install.sh | sh
```

默认装到 `/Applications`（没有写权限时装到 `~/Applications`）。可选环境变量：`ARIES_VERSION=0.1.0` 指定版本，
`ARIES_DIR=…` 指定目录，`ARIES_NO_OPEN=1` 装完不自动打开。

**手动安装**：在 [Releases](https://github.com/caoxing9/aries/releases/latest) 下载
`Aries-<版本>-macos-aarch64.dmg`（Apple 芯片）或 `…-x86_64.dmg`（Intel）。

> Aries 用 Developer ID 签名，并通过了 Apple 公证：下载后双击即可打开，不需要先在系统设置里放行。

**更新**：Aries 启动后不久以及之后每 6 小时检查一次 GitHub Releases。有新版本时，侧边栏底部会出现
*Update to x.y.z* 按钮，点一下即可下载、校验、替换并重启。Homebrew cask 安装的始终是最新版本，之后由应用自己更新（想从 Homebrew 更新可以用 `brew upgrade --cask --greedy aries`）。

### iPhone 和 Android

**iPhone 和 iPad**：从 [App Store](https://apps.apple.com/app/aries-ai-agents/id6843902835) 安装 Aries，再和 Mac 配对（见下文）。想在新版本上架前抢先用，可以改为加入
[TestFlight 公测](https://testflight.apple.com/join/tBunR8gu)（先装苹果的 TestFlight 应用）；中国大陆区 App Store 暂未上架 Aries，大陆用户也请走 TestFlight。

如果想从源码自己装到 iPhone 上，在 Xcode 登录 Apple ID（*Settings → Accounts*），连上 iPhone，打开
*开发者模式*（*设置 → 隐私与安全性*），准备好构建工具（见下文），然后运行

```sh
cd mobile
pnpm exec expo run:ios --device --configuration Release
```

第一次 Xcode 会要求选择签名团队：在 *Signing & Capabilities* 里选你的（用免费 Apple ID 时，还要在那里给应用换一个
自己的 bundle identifier）。然后在 iPhone 上信任你的 Apple ID（*设置 → 通用 → VPN与设备管理*）。免费签名 7 天有效，到期后再运行一次即可。

Android 上，安装 Android 工作流构建的 APK（Actions → Android → Run workflow），或者连上手机后运行 `pnpm exec expo run:android`。

**连接 Mac。** 在要连接的 Mac 应用中打开 *设置 → 配对设备*，用 iPhone 扫描二维码。正式版与 Beta 并排运行时，请扫对应版本的码。配对了多台电脑时，手机的「对话」会把所有电脑的对话放在一个列表里；轻点右上角的按钮，可以只看其中一台。在 Mac 上，从侧边栏顶部的菜单选「添加主机…」加上另一台电脑，它的对话就会和本机的一起列在侧边栏里。

同一局域网可以直连。在其他网络时，手机会点对点连到 Mac，无需任何设置：能打洞就直连，打不通就经过点对点中继转发（默认用 Aries 自己的，或你自托管的 `aries-relay` 提供的）。如果还想走中继，请先在对应 Mac 应用的设置里填入自托管 `aries-relay` 地址，再扫码，让配对链接带上中继信息；配了中继的配对优先走中继，中继连不上才点对点。已有的 v2 中继可以继续使用。

## 从源码构建

需要：装有 Xcode 的 macOS、[Rust](https://rustup.rs)（stable）、Node.js 22、[pnpm](https://pnpm.io/installation) 12（`npm i -g pnpm`，会自动切到 `package.json` 指定的版本）和 Git。

### Mac 应用

```sh
cargo build -p aries-service    # 先构建服务，一次即可
cd desktop
pnpm install
ARIES_SERVICE_HOME=~/.aries-dev/service pnpm run dev  # 热重载，用单独的服务目录
pnpm run typecheck && pnpm test  # 类型检查和单元测试
pnpm run dist                    # 按本机架构打包为 dist/Aries-<版本>-mac-<arm64|x64>.dmg
```

开发时请用单独的服务目录，默认目录是已安装应用在用的。更多见 [`desktop/README.md`](desktop/README.md)。

### 手机应用

```sh
pnpm install                     # 在仓库根目录（pnpm workspace）
cd mobile
pnpm exec expo run:ios           # 构建并在 iOS 模拟器里运行（Android：`pnpm exec expo run:android`）
pnpm run typecheck
```

手机通过 Mac 应用的局域网桥或中继连接电脑：`node desktop/e2e/phone-host.mjs` 会在临时目录里起一台供测试的电脑。
更多见 [`mobile/README.md`](mobile/README.md)。

### 服务

```sh
cargo test --workspace --locked  # 服务和推送
cargo fmt --all                  # 改完 Rust 后运行，CI 会检查
```

### 目录结构

| 路径 | 内容 |
|---|---|
| `crates/aries-service/` | 宿主服务（守护进程）：运行各家 Agent（Claude Code、Codex、Gemini CLI、Antigravity、Grok Build、DeepSeek Harness），保存会话，操作文件、Git 和终端 |
| `desktop/` | Mac 应用：Electron 主进程（`src/main/`，负责服务、窗口、供手机连接的局域网桥）和 React 界面（`src/renderer/`） |
| `mobile/` | 手机应用（iPhone 和 Android）：Expo、React Native、expo-router；界面在 `src/app/`，功能在 `src/features/` |
| `packages/core/` | 两端共用：服务的数据模型和客户端、对话流和折叠、会话、中英文文案 |
| `packages/bridge/` | 手机和电脑之间的加密通道（Noise NK）、配对链接、连接电脑、加密封装 |
| `relay/` | 中继服务：在手机和电脑之间转发端到端加密的连接，可自托管 |
| `crates/aries-push/` | 推送通知的共用部分（加密封装、网关连接），服务和中继都用 |
| `crates/aries-p2p/` | 手机和 Mac 桥之间的点对点连接（iroh）：Mac 上的 `aries-p2p` 程序和手机端的原生库 |
| `assets/app-icon/` | 应用图标：SVG 源文件，`build.sh` 重新生成所有尺寸 |
| `package.json` | pnpm workspace，以及各端共用的版本号 |
| `Casks/`、`install.sh`、`scripts/` | Homebrew cask、安装脚本、版本与发布辅助脚本 |

## 发布

发布是自动的（[auto-release.yml](.github/workflows/auto-release.yml)）：每次合并到 `main` 且改动了应用，补丁版本号就加一
（0.2.1、0.2.2……）并发布。发布构建期间合并进来的改动会一起进入下一个版本。要升次版本号或主版本号：Actions →
Auto release → Run workflow。

版本号会在构建发布之前提交到 `main`（根目录和两个应用的 `package.json`、服务的 `Cargo.toml`），所以本地构建的版本号就是最近一次发布的版本，
不会把这次发布当成更新。也可以手动运行 `scripts/release.sh patch|minor|major|<x.y.z>`，它会开一个设置版本号的 PR，合并即发布。

[发布工作流](.github/workflows/release.yml) 会构建 Mac 应用（Apple 芯片和 Intel）并发布 GitHub Release。Homebrew cask 不随版本改写，
它按每个版本都带的固定文件名下载最新版本。每个版本包含：

| 文件 | 用途 |
|---|---|
| `Aries-<v>-macos-{aarch64,x86_64}.dmg` | 手动安装 |
| `Aries-<v>-macos-{aarch64,x86_64}.tar.gz` | 安装脚本 |
| `Aries-macos-{aarch64,x86_64}.tar.gz` | 同一个安装包，供 Homebrew cask 下载 |
| `Aries-<v>-mac-{arm64,x64}.zip`、`aries-mac.yml` | Mac 应用自动更新 |
| `latest-mac.yml` | 旧 bundle id 的 Mac 应用迁移到新 id |

配置了 App Store 签名密钥（`IOS_CERT_P12`、`IOS_CERT_PASSWORD`、`ASC_ISSUER_ID`、
`ASC_KEY_ID`、`ASC_KEY_P8`；描述文件由这个密钥自动生成）后，还会构建手机应用（`dev.aries.app`）的签名 `Aries.ipa`（[`mobile/scripts/ios-release.sh`](mobile/scripts/ios-release.sh)）并上传到 TestFlight，内部测试组开着「自动分发」，由 TestFlight 把每个构建发给测试员。公开测试组每天更新一次：[Public TestFlight](.github/workflows/public-testflight.yml) 每晚把最新构建提交 Beta 审核，苹果通过后测试员就能收到。Android 的 APK 手动构建：Actions → Android → Run workflow。

[CI](.github/workflows/ci.yml) 会在每次推送和 PR 时运行：Mac 应用的类型检查、单元测试和端到端测试，手机应用的类型检查和打包，共用包的测试，以及 Rust 测试。

## 致谢

- Mac 应用基于 [Electron](https://www.electronjs.org)、[React](https://react.dev) 和 [shadcn/ui](https://ui.shadcn.com)；手机应用基于 [Expo](https://expo.dev)、[React Native](https://reactnative.dev) 和 [Uniwind](https://uniwind.dev)。
- Aries 最初是 [Paseo](https://github.com/getpaseo/paseo) 的原生客户端，服务的部分行为参考了 [T3 Code](https://github.com/pingdotgg/t3code)。

## 许可证

[Apache License 2.0](LICENSE)，署名见 [NOTICE](NOTICE)。Aries 的名称和图标不随许可证授予衍生项目使用。
