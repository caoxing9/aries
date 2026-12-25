# 安装

Aries 支持 macOS 13 Ventura 及以上，Apple 芯片和 Intel 都可以。手机应用在 App Store 下载。

## Mac

### 下载安装

在[首页](https://caoxing9.github.io/aries/#download)或 [GitHub Releases](https://github.com/caoxing9/aries/releases/latest) 下载最新的 `.dmg`：Apple 芯片选 `aarch64`，Intel 选 `x86_64`。打开后把 Aries 拖进「应用程序」。

Aries 用 Developer ID 签名，并通过了 Apple 公证，双击就能打开。

### Homebrew

```sh
brew tap caoxing9/aries https://github.com/caoxing9/aries
brew trust --cask caoxing9/aries/aries
brew install --cask aries
```

Homebrew 要先信任第三方 tap 里的 cask 才会加载，也就是第二行。如果提示没有 `trust` 命令，先运行 `brew update`。

### 一行命令

```sh
curl -fsSL https://raw.githubusercontent.com/caoxing9/aries/main/install.sh | sh
```

默认装到 `/Applications`，没有写权限时装到 `~/Applications`。在 `sh` 前面加上这些变量可以改变安装方式：

| 变量 | 作用 |
|---|---|
| `ARIES_VERSION=0.2.283` | 安装指定版本，而不是最新版 |
| `ARIES_DIR=~/Apps` | 装到另一个文件夹 |
| `ARIES_NO_OPEN=1` | 装完不自动打开 |

## 智能体

Aries 运行的是各家智能体自己的命令行程序。如果你已经在终端里用 `claude` 或 `codex`，就不用再做什么：Aries 会找到它们，登录和配置也都沿用。

其他的可以在「设置 › 服务商」里安装、更新和登录。每个智能体需要什么，见[智能体与服务商](agents.md)。

## iPhone 和 iPad

从 [App Store 安装 Aries](https://apps.apple.com/app/aries-ai-agents/id6843902835)，然后[和 Mac 配对](phone.md)。

[TestFlight 公测](https://testflight.apple.com/join/tBunR8gu)能更早用到新版本。中国大陆区 App Store 暂未上架 Aries，大陆用户也请走 TestFlight。

## Android

Android 版还在测试，目前需要自己构建 APK：在你 fork 的仓库里打开「Actions › Android › Run workflow」，或者连上手机，按[手机应用的说明](https://github.com/caoxing9/aries/blob/main/mobile/README.md)操作。

## 更新

Aries 启动后不久会检查新版本，之后每 6 小时检查一次。有新版本时，侧边栏底部会出现更新按钮，点一下就会安装并重启。想马上检查，用菜单里的「Aries › 检查更新…」。

用 Homebrew 装的也是这样更新。想从 Homebrew 更新，运行 `brew upgrade --cask --greedy aries`。

## 从源码构建

Mac 应用、手机应用和服务的构建步骤都在 [README](https://github.com/caoxing9/aries/blob/main/README.zh-CN.md#从源码构建) 里。
