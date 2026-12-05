<p align="center">
  <img src="assets/app-icon/icon-macos-1024.png" width="128" alt="Aries 图标">
</p>

<h1 align="center">Aries · 白羊</h1>

<p align="center">
  一个大脑，所有设备：编程智能体的原生客户端，支持 macOS、iOS 和 Android。
</p>

<p align="center">
  <a href="https://github.com/caoxing9/aries/actions/workflows/ci.yml"><img src="https://github.com/caoxing9/aries/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/caoxing9/aries/releases/latest"><img src="https://img.shields.io/github/v/release/caoxing9/aries" alt="Release"></a>
  <a href="README.md">English</a>
</p>

---

Aries 通过自带的 Rust 服务运行电脑上的 Claude Code、Codex 和 Grok Build。你可以
在 Mac 或手机上启动智能体、跟进进度、审查改动、回答它们的提问，所有设备连的都是同一个守护进程。
服务用 Rust 编写（[`crates/aries-service/`](crates/aries-service)），Mac 应用用 Electron 和 React 编写（[`desktop/`](desktop/README.md)），手机应用（iPhone 和 Android）用 Expo 和 React Native 编写（[`mobile/`](mobile/README.md)），两端共用的代码在 [`packages/`](packages)。

> **名字的由来。** Aries 是白羊座：黄道十二宫的第一宫，火象星座。春分点也叫「白羊点」（♈），是天球坐标的原点，
> 每一颗星的位置都从这里量起。图标是一座在夜空里用霓虹画成的星辰魔法阵，正中留空：那里就是这个原点，智能体围着它转。
> 设置里还能换成别的配色，比如用白羊的火焰画成的「余烬」。

## 功能

- **项目与工作区**：本地文件夹或 git worktree，新建分支；置顶、重命名、归档
- **智能体即标签页**：一个工作区多个智能体；切换模型、模式和思考深度；斜杠命令、`@` 引用文件、图片附件；排队、插话或打断
- **实时时间线**：流式输出、工具调用、计划、权限与提问卡片、子智能体、后台任务，支持回退和分叉
- **代码审查**：改动列表、并排/统一 diff、逐行评论发回给智能体；提交记录；提交、推送、拉取、合并、贮藏；创建和合并 PR 并查看检查状态
- **终端与文件**：像 VS Code 一样的底部终端面板（⌃` 或 ⌘J）、文件树和编辑器；工作区里的任意文件都能下载到当前设备：Mac 上弹出保存面板，iPhone 上存进「文件」App 里的 Aries 文件夹，局域网和中继都能用
- **自动化、历史与用量**：到点或有事发生时开对话或运行命令，可安装别人分享的插件；已归档的智能体、各服务商的用量窗口
- **随处可用**：扫码配对 iPhone；局域网直连，在其他地方点对点直连（iroh 打洞）或通过中继连接，端到端加密（Noise）
- **键盘优先**：命令面板（⌘K）和快捷键，在输入框里打字时也能用；智能体需要你时发送桌面通知
- **自动更新**：有新版本时侧边栏会出现更新按钮

宿主服务的支持范围见[服务指南](docs/native-service.md)，Mac 应用的功能见 [`desktop/README.md`](desktop/README.md)。

## 安装

macOS 应用包自带 `aries-service`，按需启动。源码开发时先运行 `cargo build -p aries-service`，在存放代码的电脑上安装并登录要使用的 Agent CLI。智能体使用 CLI 自己的登录和配置，和在终端里直接运行 `claude`、`codex` 一致。

使用 Grok Build 时，在宿主机上安装 [Grok Build 2.x CLI](https://docs.grok.com/build/overview) 并运行 `grok login`。Aries 通过 `grok acp` 启动会话。仍在使用 1.x 的宿主机可按[官方指南](https://docs.grok.com/build/whats-new)升级。

### 会话存在哪里？

项目、工作区和对话时间线保存在运行 `aries-service` 的 Mac 上。iPhone 显示当前所选宿主的会话。切换宿主后，侧边栏会显示另一份列表；切回原宿主即可继续查看原来的对话。局域网直连和中继只是到达同一宿主的两条路径。

| 宿主                 | Mac 上的数据目录                                                      |
| -------------------- | --------------------------------------------------------------------- |
| 使用 Paseo 的旧版    | `~/.paseo/`                                                           |
| Rust 服务            | 默认 `~/.aries/service/`                                              |
| 单独安装的本地测试版 | 可用 `ARIES_SERVICE_HOME` 指定独立目录，例如 `~/.aries-beta/service/` |

**从 Paseo 迁移。** 先保留旧目录，再将项目、工作区和会话 ID 导入空的目标服务。提供商的本地会话仍在时，可以接着聊。迁移前的逐条消息和定时任务仍需通过旧宿主查看。[导入步骤](docs/native-service.md#导入旧数据)

### macOS（14 Sonoma 及以上，Apple 芯片或 Intel）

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
_Update to x.y.z_ 按钮，点一下即可下载、校验、替换并重启。Homebrew cask 安装的始终是最新版本，之后由应用自己更新（想从 Homebrew 更新可以用 `brew upgrade --cask --greedy aries`）。

### iPhone 和 Android

要从源码装到自己的 iPhone 上，在 Xcode 登录 Apple ID（_Settings → Accounts_），连上 iPhone，打开
_开发者模式_（_设置 → 隐私与安全性_），准备好构建工具（见下文），然后运行

```sh
cd mobile
npx expo run:ios --device --configuration Release
```

第一次 Xcode 会要求选择签名团队：在 _Signing & Capabilities_ 里选你的（用免费 Apple ID 时，还要在那里给应用换一个
自己的 bundle identifier）。然后在 iPhone 上信任你的 Apple ID（_设置 → 通用 → VPN与设备管理_）。免费签名 7 天有效，到期后再运行一次即可。

Android 上，安装 Android 工作流构建的 APK（Actions → Android → Run workflow），或者连上手机后运行 `npx expo run:android`。

**连接 Mac。** 在要连接的 Mac 应用中打开 _设置 → 配对设备_，用 iPhone 扫描二维码。正式版与 Beta 并排运行时，请扫对应版本的码。之后轻点手机首页的主机名称，即可从底部列表切换已配对的电脑。

同一局域网可以直连。在其他网络时，手机会点对点连到 Mac，无需任何设置：能打洞就直连，打不通就经过点对点中继转发（默认用 Aries 自己的，或你自托管的 `aries-relay` 提供的）。如果还想走中继，请先在对应 Mac 应用的设置里填入自托管 `aries-relay` 地址，再扫码，让配对链接带上中继信息；配了中继的配对优先走中继，中继连不上才点对点。已有的 v2 中继可以继续使用。

## 从源码构建

需要：装有 Xcode 的 macOS、[Rust](https://rustup.rs)（stable）、Node.js 22 和 Git。

### Mac 应用

```sh
cargo build -p aries-service    # 先构建服务，一次即可
cd desktop
npm install
ARIES_SERVICE_HOME=~/.aries-dev/service npm run dev   # 热重载，用单独的服务目录
npm run typecheck && npm test    # 类型检查和单元测试
npm run dist                     # 按本机架构打包为 dist/Aries-<版本>-mac-<arm64|x64>.dmg
```

开发时请用单独的服务目录，默认目录是已安装应用在用的。更多见 [`desktop/README.md`](desktop/README.md)。

### 手机应用

```sh
npm install                      # 在仓库根目录（npm workspace）
cd mobile
npx expo run:ios                 # 构建并在 iOS 模拟器里运行（Android：`npx expo run:android`）
npm run typecheck
```

手机通过 Mac 应用的局域网桥或中继连接电脑：`node desktop/e2e/phone-host.mjs` 会在临时目录里起一台供测试的电脑。
更多见 [`mobile/README.md`](mobile/README.md)。

### 服务

```sh
cargo test --workspace --locked  # 服务和推送
```

### 目录结构

| 路径                               | 内容                                                                                                           |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `crates/aries-service/`            | 宿主服务（守护进程）：运行 Claude Code 和 Codex，保存会话，操作文件、Git 和终端                                |
| `desktop/`                         | Mac 应用：Electron 主进程（`src/main/`，负责服务、窗口、供手机连接的局域网桥）和 React 界面（`src/renderer/`） |
| `mobile/`                          | 手机应用（iPhone 和 Android）：Expo、React Native、expo-router；界面在 `src/app/`，功能在 `src/features/`      |
| `packages/core/`                   | 两端共用：服务的数据模型和客户端、对话流和折叠、会话、中英文文案                                               |
| `packages/bridge/`                 | 手机和电脑之间的加密通道（Noise NK）、配对链接、连接电脑、加密封装                                             |
| `relay/`                           | 中继服务：在手机和电脑之间转发端到端加密的连接，可自托管                                                       |
| `crates/aries-push/`               | 推送通知的共用部分（加密封装、网关连接），服务和中继都用                                                       |
| `crates/aries-p2p/`                | 手机和 Mac 桥之间的点对点连接（iroh）：Mac 上的 `aries-p2p` 程序和手机端的原生库                               |
| `assets/app-icon/`                 | 应用图标：SVG 源文件，`build.sh` 重新生成所有尺寸                                                              |
| `package.json`                     | npm workspace，以及各端共用的版本号                                                                            |
| `Casks/`、`install.sh`、`scripts/` | Homebrew cask、安装脚本、版本与发布辅助脚本                                                                    |

## 发布

发布是自动的（[auto-release.yml](.github/workflows/auto-release.yml)）：每次合并到 `main` 且改动了应用，补丁版本号就加一
（0.2.1、0.2.2……）并发布。发布构建期间合并进来的改动会一起进入下一个版本。要升次版本号或主版本号：Actions →
Auto release → Run workflow。

版本号会在构建发布之前提交到 `main`（根目录和两个应用的 `package.json`、服务的 `Cargo.toml`），所以本地构建的版本号就是最近一次发布的版本，
不会把这次发布当成更新。也可以手动运行 `scripts/release.sh patch|minor|major|<x.y.z>`，它会开一个设置版本号的 PR，合并即发布。

[发布工作流](.github/workflows/release.yml) 会构建 Mac 应用（Apple 芯片和 Intel）并发布 GitHub Release。Homebrew cask 不随版本改写，
它按每个版本都带的固定文件名下载最新版本。每个版本包含：

| 文件                                              | 用途                                |
| ------------------------------------------------- | ----------------------------------- |
| `Aries-<v>-macos-{aarch64,x86_64}.dmg`            | 手动安装                            |
| `Aries-<v>-macos-{aarch64,x86_64}.tar.gz`         | 安装脚本                            |
| `Aries-macos-{aarch64,x86_64}.tar.gz`             | 同一个安装包，供 Homebrew cask 下载 |
| `Aries-<v>-mac-{arm64,x64}.zip`、`latest-mac.yml` | Mac 应用自动更新                    |

配置了 App Store 签名密钥（`IOS_CERT_P12`、`IOS_CERT_PASSWORD`、`IOS_PROFILE`、`ASC_APP_ID`、`ASC_ISSUER_ID`、
`ASC_KEY_ID`、`ASC_KEY_P8`）后，还会构建手机应用的签名 `Aries.ipa`（[`mobile/scripts/ios-release.sh`](mobile/scripts/ios-release.sh)）并上传到 TestFlight，然后由 CI 自己把构建发给内部测试员，并关掉 TestFlight 的邮件和通知（[`mobile/scripts/asc-testflight.mjs`](mobile/scripts/asc-testflight.mjs)）：App Store Connect 里内部测试组的「自动分发」要保持关闭，否则 TestFlight 会抢先把每个构建通知出去。Android 的 APK 手动构建：Actions → Android → Run workflow。

[CI](.github/workflows/ci.yml) 会在每次推送和 PR 时运行：Mac 应用的类型检查、单元测试和端到端测试，手机应用的类型检查和打包，共用包的测试，以及 Rust 测试。

## 致谢

- Mac 应用基于 [Electron](https://www.electronjs.org)、[React](https://react.dev) 和 [shadcn/ui](https://ui.shadcn.com)；手机应用基于 [Expo](https://expo.dev)、[React Native](https://reactnative.dev) 和 [Uniwind](https://uniwind.dev)。
