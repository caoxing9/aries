<p align="center">
  <img src="assets/app-icon/icon-macos-1024.png" width="128" alt="Aries icon">
</p>

<h1 align="center">Aries</h1>

<p align="center">
  One brain, every device: a native client for your coding agents on macOS, iOS and Android.
</p>

<p align="center">
  <a href="https://github.com/caoxing9/aries/actions/workflows/ci.yml"><img src="https://github.com/caoxing9/aries/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/caoxing9/aries/releases/latest"><img src="https://img.shields.io/github/v/release/caoxing9/aries" alt="Release"></a>
  <a href="README.zh-CN.md">简体中文</a>
</p>

---

Aries runs your coding agents (Claude Code, Codex and Grok Build) through its own Rust service on
your computer, and Aries is the window onto them: start agents, follow their work, review the diffs, answer their questions, from your
Mac or from your phone, all talking to the same daemon. The service is Rust
([`crates/aries-service/`](crates/aries-service)), the Mac app is Electron and React ([`desktop/`](desktop/README.md)),
and the phone app (iPhone and Android) is Expo and React Native ([`mobile/`](mobile/README.md)); what the two apps share is
in [`packages/`](packages).

> **The name.** Aries, the Ram: the first sign of the zodiac, and a fire sign. The spring equinox is called the First
> Point of Aries (♈): the origin every star's position is measured from. The icon is a magic circle of stars drawn in
> neon on the night sky, its centre left empty for that origin, for the agents to turn round. Settings has it in other
> lights too: Ember, the circle drawn in the Ram's fire, among them.

## Features

- **Projects and workspaces**: local folders or git worktrees, new branches; pin, rename, archive
- **Agents as tabs**: several agents per workspace; model, mode and thinking pickers; slash commands, `@` file mentions,
  image attachments; queue, steer or interrupt
- **Live timeline**: streaming output, tool calls, plans, permission and question cards, sub-agents, background work,
  rewind and fork
- **Review**: changes list, split/unified diffs, line comments sent back to the agent; commits; commit, push, pull,
  merge, stash; create and merge pull requests with their checks
- **Terminals and files**: a VS Code-style terminal panel under the workspace (⌃` or ⌘J), a file tree and an editor;
  download any file of the workspace to the device you are on, from the Mac (a save panel) or the iPhone (Aries's
  folder in the Files app), on the LAN or through the relay
- **Automations, history and usage**: a conversation or a command started on time or when something happens, with plugins others share; archived agents, per-provider usage windows
- **Everywhere**: pair your iPhone by QR code; connects on the LAN directly, and anywhere else peer to peer
  (hole punching, iroh) or through the relay, end-to-end encrypted (Noise)
- **Keyboard first**: command palette (⌘K) and shortcuts, also while you type in the composer; desktop notifications
  when an agent needs you
- **Self-updating**: a sidebar button appears when a new release is out

See the [native service guide](docs/native-service.md) for what the host service covers, and [`desktop/README.md`](desktop/README.md) for what the Mac app does.

## Install

The macOS bundle includes `aries-service` and starts it on demand. For a source checkout, build it alongside the app with `cargo build -p aries-service`. Install and sign in to the provider CLI you want to use on the host computer. An agent runs on its CLI's own login and settings, as `claude` or `codex` would in a terminal.

To use Grok Build, install the [Grok Build 2.x CLI](https://docs.grok.com/build/overview) and run `grok login` on the host. Aries launches `grok acp`. If your host still has 1.x, follow the [upgrade guide](https://docs.grok.com/build/whats-new).

### Where are my conversations?

The Mac running `aries-service` keeps the projects, workspaces and conversation timelines. Your iPhone shows the conversations on the selected host. Switch back to the original host to see its history again. A LAN connection and a relay connection to the same host show the same conversations.

| Host                     | Data directory on the Mac                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------- |
| Older builds using Paseo | `~/.paseo/`                                                                              |
| Rust service             | `~/.aries/service/` by default                                                           |
| Side-by-side local beta  | A separate directory set with `ARIES_SERVICE_HOME`, for example `~/.aries-beta/service/` |

**Migrating from Paseo.** Keep the old directory and import projects, workspaces and session IDs into an empty destination. You can resume a conversation if the provider still has its local session. Use the old host to read messages and schedules from before the migration. [Import instructions](docs/native-service.md#导入旧数据)

### macOS (14 Sonoma or later, Apple silicon or Intel)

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
_Update to x.y.z_ button appears at the bottom of the sidebar; one press downloads it, verifies its checksum, replaces
the app and restarts it. The cask installs whichever release is newest and leaves updating to the app (`brew upgrade --cask --greedy aries` does it from Homebrew).

### iPhone and Android

To install from source on your own iPhone, sign in to Xcode (_Settings → Accounts_), plug in the iPhone, turn on
_Developer Mode_ (_Settings → Privacy & Security_), set up the build tools (below) and run

```sh
cd mobile
npx expo run:ios --device --configuration Release
```

Xcode asks for a signing team the first time: pick yours in _Signing & Capabilities_ (with a free Apple ID, also give
the app a bundle identifier of your own there). Then trust your Apple ID on the iPhone (_Settings → General → VPN &
Device Management_). Free signing lasts 7 days: run it again then.

On Android, install the APK the Android workflow builds (Actions → Android → Run workflow), or `npx expo run:android`
with the phone plugged in.

**Connect to your Mac.** Open _Settings → Pair a device_ in the Mac app you want to reach and scan its QR code with your iPhone. If you run the stable and beta apps side by side, each has its own code. To switch between paired hosts, tap the host name on the phone's home screen and choose one from the bottom sheet.

On the same LAN, the phone can connect directly. From another network it reaches the Mac peer to peer, with nothing to set up: the two punch through to each other when they can, and go through a relay for peer to peer when they cannot (Aries's own, or the one your self-hosted `aries-relay` hosts). To have a relay as well, enter your self-hosted `aries-relay` address in the Mac app's settings before scanning its QR code so the pairing link includes it; a pairing with a relay goes through it first, and peer to peer only when the relay does not answer. An existing v2 relay works with the Rust host.

## Build from source

Requirements: macOS with Xcode, [Rust](https://rustup.rs) (stable), Node.js 22 and Git.

### The Mac app

```sh
cargo build -p aries-service    # the service, once
cd desktop
npm install
ARIES_SERVICE_HOME=~/.aries-dev/service npm run dev   # hot reload, on a service of its own
npm run typecheck && npm test    # types and unit tests
npm run dist                     # dist/Aries-<version>-mac-<arm64|x64>.dmg, for this Mac
```

Use a service home of its own while developing: the default one is the installed app's. More in
[`desktop/README.md`](desktop/README.md).

### The phone app

```sh
npm install                      # from the repository root (the npm workspace)
cd mobile
npx expo run:ios                 # build and run in the iOS Simulator (`npx expo run:android`: Android)
npm run typecheck
```

It talks to a computer through the Mac app's LAN bridge or the relay: `node desktop/e2e/phone-host.mjs` runs one on a
throwaway home to try it against. More in [`mobile/README.md`](mobile/README.md).

### The service

```sh
cargo test --workspace --locked  # the service and push
```

### Project layout

| Path                               | What it is                                                                                                                                |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `crates/aries-service/`            | The host service (the daemon): runs Claude Code and Codex, keeps conversations, works on files, git and terminals                         |
| `desktop/`                         | The Mac app: Electron's main process (`src/main/`, the service, the window, the LAN bridge for phones) and the React UI (`src/renderer/`) |
| `mobile/`                          | The phone app (iPhone and Android): Expo, React Native, expo-router; its screens in `src/app/`, features in `src/features/`               |
| `packages/core/`                   | What both apps share: the service's model and client, the timeline and its folding, the session, the strings in both languages            |
| `packages/bridge/`                 | The encrypted channel between a phone and a computer (Noise NK), pairing links, reaching a host, sealing                                  |
| `relay/`                           | The relay: forwards end-to-end encrypted connections between a phone and a computer; self-hostable                                        |
| `crates/aries-push/`               | Push notifications' shared part (sealing, the gateway's socket), the service's and the relay's                                            |
| `crates/aries-p2p/`                | Peer to peer (iroh) between a phone and the Mac's bridge: the Mac's `aries-p2p` and the phones' native library                            |
| `assets/app-icon/`                 | The app icon: SVG sources, `build.sh` regenerates every size                                                                              |
| `package.json`                     | The npm workspace, and the version every build takes                                                                                      |
| `Casks/`, `install.sh`, `scripts/` | Homebrew cask, installer, versioning and release helpers                                                                                  |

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

| Asset                                             | For                                      |
| ------------------------------------------------- | ---------------------------------------- |
| `Aries-<v>-macos-{aarch64,x86_64}.dmg`            | Installing by hand                       |
| `Aries-<v>-macos-{aarch64,x86_64}.tar.gz`         | The installer                            |
| `Aries-macos-{aarch64,x86_64}.tar.gz`             | The same archives, for the Homebrew cask |
| `Aries-<v>-mac-{arm64,x64}.zip`, `latest-mac.yml` | The Mac app updating itself              |

With App Store signing secrets set (`IOS_CERT_P12`, `IOS_CERT_PASSWORD`, `IOS_PROFILE`, `ASC_APP_ID`,
`ASC_ISSUER_ID`, `ASC_KEY_ID`, `ASC_KEY_P8`), it also builds the phone app's signed `.ipa`
([`mobile/scripts/ios-release.sh`](mobile/scripts/ios-release.sh)) and uploads it to TestFlight, then hands the build to
the internal testers itself, with TestFlight's email and notification off
([`mobile/scripts/asc-testflight.mjs`](mobile/scripts/asc-testflight.mjs)): keep "automatic distribution" off for the
internal group in App Store Connect, or TestFlight announces each build before that. Android's APK is built by hand:
Actions → Android → Run workflow.

[CI](.github/workflows/ci.yml) runs on every push and pull request: the Mac app's type check, unit and end-to-end tests,
the phone app's type check and bundle, the shared packages' tests, and the Rust tests.

## Acknowledgements

- The Mac app is built with [Electron](https://www.electronjs.org), [React](https://react.dev) and
  [shadcn/ui](https://ui.shadcn.com); the phone app with [Expo](https://expo.dev),
  [React Native](https://reactnative.dev) and [Uniwind](https://uniwind.dev).
