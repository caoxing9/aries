# Install

Aries runs on macOS 13 Ventura or later, on Apple silicon and Intel. The phone app is on the App Store.

## Mac

### Download

Get the newest `.dmg` from the [home page](https://caoxing9.github.io/aries/#download) or from [GitHub Releases](https://github.com/caoxing9/aries/releases/latest): `aarch64` is for Apple silicon, `x86_64` for Intel. Open it and drag Aries to Applications.

Aries is signed with a Developer ID and notarized by Apple, so it opens with a double-click.

### Homebrew

```sh
brew tap caoxing9/aries https://github.com/caoxing9/aries
brew trust --cask caoxing9/aries/aries
brew install --cask aries
```

Homebrew loads a cask from someone else's tap only once you trust it, which is the second line. If it does not know `trust`, run `brew update` first.

### One line

```sh
curl -fsSL https://raw.githubusercontent.com/caoxing9/aries/main/install.sh | sh
```

It installs into `/Applications`, or `~/Applications` when that is not writable. Set these before `sh` to change what it does:

| Variable | What it does |
|---|---|
| `ARIES_VERSION=0.2.283` | Installs that version instead of the newest |
| `ARIES_DIR=~/Apps` | Installs into another folder |
| `ARIES_NO_OPEN=1` | Does not open Aries afterwards |

## Agents

Aries runs the agents' own command-line programs. If you already use `claude` or `codex` in a terminal, they are ready: Aries finds them, with their sign-in and settings.

For the rest, open *Settings › Providers*. It installs and updates agents and signs in to those that need it. [Agents and providers](agents.md) has what each one requires.

## iPhone and iPad

Install [Aries from the App Store](https://apps.apple.com/app/aries-ai-agents/id6843902835), then [pair it with your Mac](phone.md).

The [TestFlight beta](https://testflight.apple.com/join/tBunR8gu) has new builds before the App Store does. It is also the way in from China mainland, where the App Store does not carry Aries yet.

## Android

The Android app is in testing. For now you build the APK yourself: in your fork of the repository, open *Actions › Android › Run workflow*, or follow the [phone app's guide](https://github.com/caoxing9/aries/blob/main/mobile/README.md) with the phone plugged in.

## Updates

Aries looks for a new version shortly after launch and every 6 hours. When there is one, an *Update* button appears at the bottom of the sidebar: one press installs it and restarts the app. *Aries › Check for Updates…* looks right away.

This is also how a copy installed with Homebrew updates. To update it from Homebrew instead, run `brew upgrade --cask --greedy aries`.

## Build from source

The [README](https://github.com/caoxing9/aries#build-from-source) has the steps for the Mac app, the phone app and the service.
