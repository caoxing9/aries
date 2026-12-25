<p align="center">
  <img src="assets/app-icon/icon-macos-1024.png" width="128" alt="Aries icon">
</p>

<h1 align="center">Aries</h1>

<p align="center">
  One brain, every device: command your AI agents from your Mac, iPhone and Android.
</p>

<p align="center">
  <a href="https://github.com/caoxing9/aries/actions/workflows/ci.yml"><img src="https://github.com/caoxing9/aries/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/caoxing9/aries/releases/latest"><img src="https://img.shields.io/github/v/release/caoxing9/aries" alt="Release"></a>
  <a href="https://caoxing9.github.io/aries/docs/">Docs</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/caoxing9/aries/releases/latest"><img src="https://img.shields.io/badge/Download_for_Mac-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download for Mac"></a>
  <a href="https://apps.apple.com/app/aries-ai-agents/id6843902835"><img src="docs/badges/app-store-en.svg" height="40" alt="Download on the App Store"></a>
</p>

<p align="center">
  <sub>iPhone and iPad · newest builds in the <a href="https://testflight.apple.com/join/tBunR8gu">TestFlight beta</a></sub>
</p>

---

<img src="docs/screenshots/conversation-light.webp" alt="An agent's finished turn in Aries: its plan, edits and test run beside the reply, and the diff it left in the Changes panel; in front, the same conversation on the iPhone">

Aries runs your coding agents (Claude Code, Codex, Gemini CLI, Antigravity, Grok Build and DeepSeek Harness) through its own Rust service on
your computer, and Aries is the window onto them: start agents, follow their work, review the diffs, answer their questions, from your
Mac or from your phone, all talking to the same daemon. The service is Rust
([`crates/aries-service/`](crates/aries-service)), the Mac app is Electron and React ([`desktop/`](desktop/README.md)),
and the phone app (iPhone and Android) is Expo and React Native ([`mobile/`](mobile/README.md)); what the two apps share is
in [`packages/`](packages).

> **The name.** Aries, the Ram: the first sign of the zodiac, and a fire sign. The spring equinox is called the First
> Point of Aries (♈): the origin every star's position is measured from. The icon is the Ram's horns, two strokes
> from one foot, and they grow while your agents work. Settings has others: Synthwave, a magic circle of stars in neon,
> and Ember, the same circle drawn in the Ram's fire, among them.

## Use another computer from this one

The computer with the sign-in, or the power, is often not the one you are at. Pair the two and choose what you want from the other one. They need not be on the same network: on the LAN they connect directly, and from anywhere else peer to peer or through the relay, end-to-end encrypted. Aries stays open on both.

| | **Borrow its Claude** | **Remote control** |
|---|---|---|
| Good for | A computer where Claude is not signed in, or not installed | Work that lives on the other computer |
| Claude Code runs | On the other computer, with its sign-in and its usage | On the other computer; so do its other agents |
| Files and commands | **Here**, in the folder you choose | There |
| Conversations | Here, in this computer's project | There, listed in your sidebar beside this one's |

<img src="docs/screenshots/borrow-light.webp" alt="A new conversation on this Mac's project, its agent being chosen: this computer's, or the Studio Mac's">

**To borrow Claude**

1. In the menu at the top of the sidebar, choose *Add host… → Borrow Claude*, then a computer nearby. For one elsewhere, paste its link: on that computer, *Settings → Connections → Pair a device → Only Claude on this Mac*.
2. Start a new conversation in a project here and choose whose agent it gets, under the box.

The agent works only through this computer's Aries: it reads, edits and runs commands in that folder, and sees none of the other computer's files, projects or conversations. What it reads is sent to the other computer, which passes it on to Claude. Commands run in a sandbox kept to the folder; you are asked before one uses the network, your git sign-in or a file such as `.env`.

> A computer you pair from the dialog is **trusted fully**: a new conversation with its agent starts in Bypass, where commands run outside that sandbox, as you, and nothing is asked. In any other mode you are asked each time. For a computer that is not yours, turn it off in *Settings → Connections*.

Borrowing works between Macs, with Claude Code only for now. It takes pictures but no other attachments. To take a folder back, press *Stop access* in *Settings → Connections*.

## Features

- **Projects and workspaces**: local folders or git worktrees, new branches; pin, rename, archive
- **Agents as tabs**: several agents per workspace; model, mode and thinking pickers; slash commands, `@` file mentions,
  image attachments; queue, steer or interrupt
- **Live timeline**: streaming output, tool calls, plans, permission and question cards, sub-agents, background work,
  rewind and fork
- **Several agents on one task**: a conversation hands parts of its work to agents of other providers (Claude, Codex,
  Gemini, Antigravity, Grok, DeepSeek), each on a worktree of its own, then has others review it; the run folds into one row, each worker a click away
- **Review**: changes list, split/unified diffs, line comments sent back to the agent; commits; commit, push, pull,
  merge, stash; create and merge pull requests with their checks
- **Terminals and files**: a VS Code-style terminal panel under the workspace (⌃` or ⌘J), a file tree and an editor;
  download any file of the workspace to the device you are on, from the Mac (a save panel) or the iPhone (Aries's
  folder in the Files app), on the LAN or through the relay
- **Automations, history and usage**: a conversation or a command started on time or when something happens, with plugins others share; archived agents, per-provider usage windows
- **Another computer**: borrow its Claude for a folder here, or work on its projects from here, on any network;
  [how it works](#use-another-computer-from-this-one)
- **Everywhere**: pair your iPhone by QR code; connects on the LAN directly, and anywhere else peer to peer
  (hole punching, iroh) or through the relay, end-to-end encrypted (Noise)
- **Keyboard first**: command palette (⌘K) and shortcuts, also while you type in the composer; desktop notifications
  when an agent needs you; the agents' work at the Mac's notch, and on the iPhone's Dynamic Island and Lock Screen
- **Dictation**: speak into the composer, through macOS's dictation, a speech model the service runs on your Mac, or a
  cloud service of your own
- **Self-updating**: a sidebar button appears when a new release is out

How to use each of these is in the [documentation](https://caoxing9.github.io/aries/docs/). See the [native service guide](docs/native-service.md) for what the host service covers, and [`desktop/README.md`](desktop/README.md) for what the Mac app does.

### A closer look

**On your phone.** The iPhone app (on the [App Store](https://apps.apple.com/app/aries-ai-agents/id6843902835)) pairs with your Mac by QR code or right over the Wi-Fi: every conversation, its diffs, and its approvals, wherever you are.

<img src="docs/screenshots/nearby-light.webp" alt="Add host: four Macs found on this network, one paired already; beside it the iPhone connected to that Mac over the local network">

**At the notch, and on the phone.** The agents at work, at the top of the screen: answer an approval from there, or open a conversation. The iPhone gets the same approval.

<img src="docs/screenshots/island-light.webp" alt="The island at the notch, open: a conversation waiting for an approval, two running, one done, and what is left of each plan">

**Several agents, one task.** Codex builds the index and Grok the page, each on its own worktree; then Codex and Claude review.

<img src="docs/screenshots/orchestration-light.webp" alt="A conversation that split its work between Codex and Grok, then had Codex and Claude review it; one worker open at the side">

**Review.** Every change, side by side or in one column; comment on a line and it goes back to the agent.

<img src="docs/screenshots/review-light.webp" alt="All of a workspace's changes side by side, with a box to ask the agent about them">

**⌘K.** Any conversation, project, automation or action.

<img src="docs/screenshots/palette-light.webp" alt="The command palette over a conversation">

**Shared memory.** One memory for every agent, whichever provider: what you like and what each project needs. Agents search it and save to it; a worker's suggestion waits for you.

<img src="docs/screenshots/memory-light.webp" alt="Settings, Memory: what every agent remembers of you and of each project, one memory a worker suggested waiting for review">

**Skills and MCP.** What one agent has, every agent can have: Aries writes each into the agent's own files.

<img src="docs/screenshots/skills-light.webp" alt="Settings, Skills: the skills each agent has, which are shared with every agent, and how much each is used">

<img src="docs/screenshots/mcp-light.webp" alt="Settings, MCP: the MCP servers each agent has, and which are not shared with every agent yet">

**1Password.** API keys as 1Password references, read when an agent starts; agents are told the names, never the values.

<img src="docs/screenshots/secrets-light.webp" alt="Settings, Environment: secrets kept as 1Password references, and how Aries reads them">

**Voice.** macOS dictation, or a speech model on your Mac; the phone dictates through the Mac.

<img src="docs/screenshots/voice-light.webp" alt="Settings, Dictation: macOS dictation, two speech models to run on the Mac, or a cloud service">

<details>
<summary>The same in dark mode</summary>

<img src="docs/screenshots/conversation-dark.webp" alt="An agent's finished turn in Aries: its plan, edits and test run beside the reply, and the diff it left in the Changes panel">

<img src="docs/screenshots/borrow-dark.webp" alt="A new conversation on this Mac's project, its agent being chosen: this computer's, or the Studio Mac's">

<img src="docs/screenshots/nearby-dark.webp" alt="Add host: four Macs found on this network, one paired already; beside it the iPhone connected to that Mac over the local network">

<img src="docs/screenshots/island-dark.webp" alt="The island at the notch, open: a conversation waiting for an approval, two running, one done, and what is left of each plan">

<img src="docs/screenshots/orchestration-dark.webp" alt="A conversation that split its work between Codex and Grok, then had Codex and Claude review it; one worker open at the side">

<img src="docs/screenshots/review-dark.webp" alt="All of a workspace's changes side by side, with a box to ask the agent about them">

<img src="docs/screenshots/palette-dark.webp" alt="The command palette over a conversation">

<img src="docs/screenshots/memory-dark.webp" alt="Settings, Memory, in dark mode">

<img src="docs/screenshots/skills-dark.webp" alt="Settings, Skills, in dark mode">

<img src="docs/screenshots/mcp-dark.webp" alt="Settings, MCP, in dark mode">

<img src="docs/screenshots/secrets-dark.webp" alt="Settings, Environment, in dark mode">

<img src="docs/screenshots/voice-dark.webp" alt="Settings, Dictation, in dark mode">

</details>

## Install

The macOS bundle includes `aries-service` and starts it on demand. For a source checkout, build it alongside the app with `cargo build -p aries-service`. Install and sign in to the provider CLI you want to use on the host computer. An agent runs on its CLI's own login and settings, as `claude` or `codex` would in a terminal.

To use Grok Build, install the [Grok Build 2.x CLI](https://docs.grok.com/build/overview) and run `grok login` on the host. Aries launches `grok acp`. If your host still has 1.x, follow the [upgrade guide](https://docs.grok.com/build/whats-new).

To use DeepSeek Harness (preview), install it from *Settings → Coding agents*, or yourself with `npm install -g @deepseek-ai/dsh` (0.3.0-rc.3 or later, Node.js 24), then enter the base URL (empty for DeepSeek's own API) and your API key under *Settings → Coding agents → DeepSeek Harness*. Aries launches `dsh --profile acp`. It runs in its own file sandbox and asks only when it wants to step outside it: *Workspace* writes inside the project, *Read Only* changes nothing, *Full Access* has no sandbox.

DeepSeek's models also run in Claude Code: *Settings → Coding agents → Add provider* has a DeepSeek entry under *API endpoints* (its Anthropic-compatible endpoint, `https://api.deepseek.com/anthropic`), which only needs your API key.

Gemini CLI (`gemini`) and Antigravity CLI (`agy`, 1.5.1 or later, below 2) both run over the Agent Client Protocol. If either is missing, *Settings → Coding agents* installs it (Gemini CLI from npm, so it needs Node.js 20 or later). Antigravity signs in from the same page: Aries opens the Google sign-in in your browser and you paste the code it shows back into Aries.

### Where are my conversations?

The Mac running `aries-service` keeps the projects, workspaces and conversation timelines. Your iPhone shows the conversations on the selected host. Switch back to the original host to see its history again. A LAN connection and a relay connection to the same host show the same conversations.

| Host | Data directory on the Mac |
|---|---|
| Older builds using Paseo | `~/.paseo/` |
| Rust service | `~/.aries/service/` by default |
| Side-by-side local beta | A separate directory set with `ARIES_SERVICE_HOME`, for example `~/.aries-beta/service/` |

**Migrating from Paseo.** Keep the old directory and import projects, workspaces and session IDs into an empty destination. You can resume a conversation if the provider still has its local session. Use the old host to read messages and schedules from before the migration. [Import instructions](docs/native-service.md#导入旧数据)

### macOS (13 Ventura or later, Apple silicon or Intel)

**Homebrew**

```sh
brew tap caoxing9/aries https://github.com/caoxing9/aries
brew trust --cask caoxing9/aries/aries
brew install --cask aries
```

Homebrew loads a cask from a tap that is not its own only once you trust it: that is the second line. If it does not
know `trust`, run `brew update` first.

**One line**

```sh
curl -fsSL https://raw.githubusercontent.com/caoxing9/aries/main/install.sh | sh
```

It installs into `/Applications` (or `~/Applications` when that is not writable). Options:
`ARIES_VERSION=0.1.0` installs a given version, `ARIES_DIR=…` another directory, `ARIES_NO_OPEN=1` does not
launch it afterwards.

**By hand**: download `Aries-<version>-macos-aarch64.dmg` (Apple silicon) or `…-x86_64.dmg` (Intel) from
[Releases](https://github.com/caoxing9/aries/releases/latest).

> Aries is signed with a Developer ID and notarized by Apple: it opens with a double-click, nothing to allow first.

**Updates**: Aries checks GitHub Releases shortly after launch and every 6 hours. When a newer version is out, an
*Update to x.y.z* button appears at the bottom of the sidebar; one press downloads it, verifies its checksum, replaces
the app and restarts it. The cask installs whichever release is newest and leaves updating to the app (`brew upgrade --cask --greedy aries` does it from Homebrew).

### iPhone and Android

**iPhone and iPad**: install Aries from the [App Store](https://apps.apple.com/app/aries-ai-agents/id6843902835), then pair it with your Mac (below). To get new builds before
they reach the App Store, join the [TestFlight beta](https://testflight.apple.com/join/tBunR8gu) instead (install Apple's TestFlight app first); it is also the
way in from China mainland, where the App Store does not carry Aries yet.

To build it from source for your own iPhone instead, sign in to Xcode (*Settings → Accounts*), plug in the iPhone, turn on
*Developer Mode* (*Settings → Privacy & Security*), set up the build tools (below) and run

```sh
cd mobile
pnpm exec expo run:ios --device --configuration Release
```

Xcode asks for a signing team the first time: pick yours in *Signing & Capabilities* (with a free Apple ID, also give
the app a bundle identifier of your own there). Then trust your Apple ID on the iPhone (*Settings → General → VPN &
Device Management*). Free signing lasts 7 days: run it again then.

On Android, install the APK the Android workflow builds (Actions → Android → Run workflow), or `pnpm exec expo run:android`
with the phone plugged in.

**Connect to your Mac.** Open *Settings → Pair a device* in the Mac app you want to reach and scan its QR code with your iPhone. If you run the stable and beta apps side by side, each has its own code. With several computers paired, *Chats* lists every one's conversations together; tap the button at its top right to see one computer's alone. On the Mac, *Add host…* in the menu at the top of the sidebar adds another computer, whose conversations are then listed beside this one's.

On the same LAN, the phone can connect directly. From another network it reaches the Mac peer to peer, with nothing to set up: the two punch through to each other when they can, and go through a relay for peer to peer when they cannot (Aries's own, or the one your self-hosted `aries-relay` hosts). To have a relay as well, enter your self-hosted `aries-relay` address in the Mac app's settings before scanning its QR code so the pairing link includes it; a pairing with a relay goes through it first, and peer to peer only when the relay does not answer. An existing v2 relay works with the Rust host.

## Build from source

Requirements: macOS with Xcode, [Rust](https://rustup.rs) (stable), Node.js 22, [pnpm](https://pnpm.io/installation) 12 (`npm i -g pnpm`: it takes the version `package.json` names) and Git.

### The Mac app

```sh
cargo build -p aries-service    # the service, once
cd desktop
pnpm install
ARIES_SERVICE_HOME=~/.aries-dev/service pnpm run dev  # hot reload, on a service of its own
pnpm run typecheck && pnpm test  # types and unit tests
pnpm run dist                    # dist/Aries-<version>-mac-<arm64|x64>.dmg, for this Mac
```

Use a service home of its own while developing: the default one is the installed app's. More in
[`desktop/README.md`](desktop/README.md).

### The phone app

```sh
pnpm install                     # from the repository root (the pnpm workspace)
cd mobile
pnpm exec expo run:ios           # build and run in the iOS Simulator (`pnpm exec expo run:android`: Android)
pnpm run typecheck
```

It talks to a computer through the Mac app's LAN bridge or the relay: `node desktop/e2e/phone-host.mjs` runs one on a
throwaway home to try it against. More in [`mobile/README.md`](mobile/README.md).

### The service

```sh
cargo test --workspace --locked  # the service and push
cargo fmt --all                  # after changing Rust; CI checks it
```

### Project layout

| Path | What it is |
|---|---|
| `crates/aries-service/` | The host service (the daemon): runs the agents (Claude Code, Codex, Gemini CLI, Antigravity, Grok Build, DeepSeek Harness), keeps conversations, works on files, git and terminals |
| `desktop/` | The Mac app: Electron's main process (`src/main/`, the service, the window, the LAN bridge for phones) and the React UI (`src/renderer/`) |
| `mobile/` | The phone app (iPhone and Android): Expo, React Native, expo-router; its screens in `src/app/`, features in `src/features/` |
| `packages/core/` | What both apps share: the service's model and client, the timeline and its folding, the session, the strings in both languages |
| `packages/bridge/` | The encrypted channel between a phone and a computer (Noise NK), pairing links, reaching a host, sealing |
| `relay/` | The relay: forwards end-to-end encrypted connections between a phone and a computer; self-hostable |
| `crates/aries-push/` | Push notifications' shared part (sealing, the gateway's socket), the service's and the relay's |
| `crates/aries-p2p/` | Peer to peer (iroh) between a phone and the Mac's bridge: the Mac's `aries-p2p` and the phones' native library |
| `assets/app-icon/` | The app icon: SVG sources, `build.sh` regenerates every size |
| `package.json` | The pnpm workspace, and the version every build takes |
| `Casks/`, `install.sh`, `scripts/` | Homebrew cask, installer, versioning and release helpers |

## Release

Releases are automatic ([auto-release.yml](.github/workflows/auto-release.yml)): every merge to `main` that changes
the app raises the patch version by one (0.2.1, 0.2.2, …) and releases it. Merges made while a release is building
go out together as the next one. For a minor or major version: Actions → Auto release → Run workflow.

The version is committed to `main` (`package.json`, the apps' `package.json`, the service's `Cargo.toml`) before the release is built, so a local
build names itself what was released last and does not offer that release as an update. By hand,
`scripts/release.sh patch|minor|major|<x.y.z>` opens a pull request that sets the version; merging it releases it.

The [release workflow](.github/workflows/release.yml) builds the Mac app (Apple silicon and Intel) and publishes the GitHub
Release. The Homebrew cask is not rewritten: it downloads the newest release by a name every release carries. Each
release has:

| Asset | For |
|---|---|
| `Aries-<v>-macos-{aarch64,x86_64}.dmg` | Installing by hand |
| `Aries-<v>-macos-{aarch64,x86_64}.tar.gz` | The installer |
| `Aries-macos-{aarch64,x86_64}.tar.gz` | The same archives, for the Homebrew cask |
| `Aries-<v>-mac-{arm64,x64}.zip`, `aries-mac.yml` | The Mac app updating itself |
| `latest-mac.yml` | Macs with the old bundle id moving to the new one |

With App Store signing secrets set (`IOS_CERT_P12`, `IOS_CERT_PASSWORD`, `ASC_ISSUER_ID`, `ASC_KEY_ID`,
`ASC_KEY_P8`; the key makes the provisioning profiles), it also builds the phone app's (`dev.aries.app`) signed `.ipa`
([`mobile/scripts/ios-release.sh`](mobile/scripts/ios-release.sh)) and uploads it to TestFlight, whose internal group
has "automatic distribution" on and hands each build to its testers. The public group gets one build a day: each night
[Public TestFlight](.github/workflows/public-testflight.yml) submits the newest one for Beta App Review, and its testers
have it once Apple approves it. Android's APK is built by hand: Actions → Android → Run workflow.

[CI](.github/workflows/ci.yml) runs on every push and pull request: the Mac app's type check, unit and end-to-end tests,
the phone app's type check and bundle, the shared packages' tests, and the Rust tests.

## Acknowledgements

- The Mac app is built with [Electron](https://www.electronjs.org), [React](https://react.dev) and
  [shadcn/ui](https://ui.shadcn.com); the phone app with [Expo](https://expo.dev),
  [React Native](https://reactnative.dev) and [Uniwind](https://uniwind.dev).
- Aries began as a native client for [Paseo](https://github.com/getpaseo/paseo), and some of the service's behaviour
  follows [T3 Code](https://github.com/pingdotgg/t3code).

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for attributions. The name Aries and its icon are not licensed for
use by forks.
