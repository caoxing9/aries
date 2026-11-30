# Sophon desktop (Electron)

The Electron client that is to replace the NSH app on the desktop. It talks to
the same `sophon-service` over the same WebSocket protocol; the service is
unchanged.

```
sophon-service (Rust)        ← unchanged
      ▲ WebSocket on 127.0.0.1, hello with the local credential
      │
desktop/
  src/main/        finds and starts the service (`daemon start`), reads its
                   address and token, opens folders and links; the window,
                   menu bar, notifications, `sophon://` links, diagnostics
                   and updates
  src/preload/     `window.sophon`: what the renderer may ask of the main process
  src/renderer/    React 19 + Tailwind 4: the whole UI, connected to the
                   service directly
```

## Develop

```sh
cargo build -p sophon-service        # from the repository root, once
cd desktop
npm install
npm run dev                          # Electron with hot reload
```

`npm run typecheck`, `npm test` (Vitest) and `npm run build` are what CI runs.
`npm run e2e` and `npm run e2e:shell` run the built app on a throwaway home
(`e2e/harness.mjs`), with screenshots in `e2e/shots/`.

The app starts the service on `~/.sophon/service`, the one the installed
Sophon uses. **Use a throwaway home while developing**: the service adopts
`~/.paseo` on its first start and stops the Paseo daemons it finds.

```sh
SOPHON_SERVICE_HOME=~/.sophon-dev/service npm run dev
```

| Variable | What it does |
|---|---|
| `SOPHON_SERVICE_HOME` | The service's home (default `~/.sophon/service`); `<dir>/service` also keeps the bridge's keys, paired devices and hosts in `<dir>` |
| `SOPHON_DATA_DIR` | Where the bridge's keys, paired devices and hosts are kept (default `~/.sophon`, the NSH app's) |
| `SOPHON_SERVICE_BIN` | The `sophon-service` program to run |
| `SOPHON_SERVICE_DIR` | A folder holding `sophon-service` |

Without these, the program is the one a packaged app carries, else
`../target/debug/sophon-service`, else `../target/release/…`, else the first on
`PATH`.

## The shell

What makes it a Mac app, in `src/main/` and `features/shell/`:

- **Window**: `titleBarStyle: 'hidden'` with the traffic lights at
  (18, 17), `vibrancy: 'sidebar'`. The page is transparent where the sidebar
  is (`html.vibrant` in `styles.css`) and `<main>` is opaque. Beside the
  traffic lights, the sidebar toggle (⌘B), Back (⌘[) and Forward (⌘])
  (`TitlebarControls`, over the views in `useApp().view`, `store/shell.ts`).
  With the sidebar hidden, a header at the window's top-left leaves
  `var(--titlebar-inset)` free on its left (`pl-[calc(var(--titlebar-inset,0px)+0.75rem)]`,
  as `WorkspaceView`'s does); in full screen the inset is smaller. The
  window's place is kept, one instance runs at a time, and the Dock icon
  opens the window again.
- **Appearance**: `useSettings().appearance` sets `nativeTheme.themeSource`
  (and so `prefers-color-scheme`); it is kept so the next window opens in it.
- **Menu bar** (`src/main/menu.ts`): the system's items by role; the app's
  send `menu` with a registry command id, which the renderer runs
  (`registerCommands` in `lib/registry.ts`):

  | Id | Shortcut | Where | Registered by |
  |---|---|---|---|
  | `settings.open` | ⌘, | Sophon › Settings… | Settings |
  | `workspace.new` | ⌘N | File › New Workspace | shell |
  | `conversation.new` | ⌘T | File › New Conversation | shell |
  | `project.add` | ⇧⌘O | File › Add Project… | shell |
  | `palette.open` | ⌘K | View › Command Palette… | the palette |
  | `sidebar.toggle` | ⌘B | View › Toggle Sidebar | shell |
  | `navigate.back` / `navigate.forward` | ⌘[ / ⌘] | View › Back / Forward | shell |
  | `diagnostics.copy` | | Help › Copy Diagnostics | shell |

  On macOS a key reaches the page first: a feature that binds the same key
  itself and calls `preventDefault` keeps it, and the menu's item does not
  run a second time.
- **Notifications**: when an agent finishes, fails or asks for something
  (`notifyOnFinish`, `notifyOnAttention`), unless the window is focused on
  that agent; a click brings the window forward and opens it. The Dock's
  badge counts the agents waiting for an answer.
- **Links**: `sophon://` opens the app; `window.sophon.onOpenUrl` gets the
  link (also the one that opened it). `sophon://agent/<id>` and
  `sophon://workspace/<id>` open what they name. Only a packaged app makes
  itself the scheme's handler.
- **Diagnostics**: `window.sophon.diagnostics()` / `copyDiagnostics()` give
  the versions, the service program and home, and the last 200 lines of
  `service.log`, with the credential, keys and the home folder blanked.
- **Updates**: `window.sophon.updates` (`state`, `onState`, `check`,
  `install`); the sidebar shows "Update to …" once one has downloaded, and
  Sophon › Check for Updates… looks by hand.

## Package

```sh
cd desktop
npm run dist          # release service, then dist/Sophon-<version>-mac-arm64.{dmg,zip}
```

`scripts/stage-service.sh` builds `sophon-service` in release mode and puts
it, with the plugins in `plugins/` that come with Sophon, in
`build/service/`; electron-builder (`electron-builder.yml`) carries that into
`Sophon.app/Contents/Resources/service/`, where the app looks first. No Node
is carried: the service runs the agents' CLIs, which it finds on the login
shell's `PATH`, in the usual install folders and inside the Claude and Codex
apps, as with the NSH app. `--universal` builds an arm64 and x86_64 service
in one binary (needs `rustup target add x86_64-apple-darwin`), for
`npm run package -- --arm64 --x64`.

Signing uses a "Developer ID Application" identity from the keychain, or
`CSC_LINK` (base64 .p12) and `CSC_KEY_PASSWORD`; every Mach-O file is signed
with the hardened runtime and `build/entitlements.mac.plist`, the service in
Resources too. Notarization runs when `APPLE_API_KEY` (path to the .p8),
`APPLE_API_KEY_ID` and `APPLE_API_ISSUER` are set. Without an identity, sign
ad hoc so the arm64 app opens:

```sh
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac --arm64 --publish never -c.mac.identity=-
node e2e/packaged.mjs      # opens it on a throwaway home: it must run the service it carries
```

While the NSH app is still released, this one has its own bundle id
(`dev.sophon.desktop`), data folder (`~/Library/Application
Support/dev.sophon.desktop`) and update channel, but the same name: its
`Sophon.app` takes the NSH app's place in /Applications.

## Release

Actions → **Desktop release** → Run workflow, with a version
(`.github/workflows/desktop-release.yml`). It builds the release service,
packages, signs and notarizes when the secrets are set (`MACOS_CERT_P12`,
`MACOS_CERT_PASSWORD`, `ASC_KEY_P8`, `ASC_KEY_ID`, `ASC_ISSUER_ID`, as the NSH
release), and publishes:

- `desktop-v<version>`: the release to keep, with the .dmg and .zip;
- `desktop-latest`: the same files and `latest-mac.yml`, replaced each time.
  It is where installed apps look for updates (`publish` in
  `electron-builder.yml`).

Both are pre-releases and never "latest", and their tags are not `v*`, so the
NSH app's updater, its release workflow and the Homebrew cask do not see
them. An app updates itself only when it is signed with a Developer ID
(Squirrel checks the new app's signature against its own); an ad hoc build
says so in its update state. `SOPHON_UPDATE_URL=<folder URL>` points an app
at another feed (a `dist/` served locally) to try an update.

## What is here

- Connection: start the service, hello with the local credential, reconnect
  with backoff, a banner while disconnected
- Sidebar: pinned workspaces, projects and their workspaces with status dots
  and diff stats; pin, rename, archive; add a project folder
- New workspace: project, local or worktree, agent, model, thinking and mode,
  first message, in one request
- Workspace: one tab per conversation, a new conversation tab (⌘T), rename and
  archive
- Conversation: live streaming (text deltas, tool calls replaced by id, task
  list, compaction and retries), history paging upwards, Markdown with Shiki
  highlighting, tool rows that open to their detail, the context meter
- Permission cards: tool (the service's actions: Allow, Always allow, Deny),
  plan, and questions with options and a free answer
- Composer: Enter sends, Shift+Enter breaks the line (input methods are left
  alone), Esc or the button stops, Tab takes the suggested next message; while
  the agent works a message joins the turn
- Live model, thinking and mode pickers
- Devices & hosts (`src/main/bridge`, `features/hosts`): the NSH app's LAN
  bridge, its place at the relay and push to paired phones, ported and kept
  in its files (`~/.sophon/bridge.json`, `push.json`, `hosts.json`), so
  phones paired with the NSH app stay paired; the pairing QR code, a phone's
  request to pair, the devices connected and paired (a folder, remove,
  unpair all), the relay; spaces; other computers (nearby on the LAN, a
  pairing link, an address), the page's client reaching them through a
  loopback proxy that holds their keys

- Review (`features/review`): the Changes panel (⇧⌘D) with live unified or
  split diffs, line and selection comments sent to the agent as one review,
  commits and their diffs; the branch menu (commit, push, pull, switch,
  stash, merge into base), pull requests with their badge and merge
- Terminals and files (`features/terminal`): xterm.js terminals in the bottom
  panel (⌘J, ⌃`), the file tree (⇧⌘E) with its menu, a CodeMirror editor
  with a conflict-checked save (⌘S), image previews, downloads
- Conversation (`features/conversation`): pictures and files attached by
  paste, drop or picker; slash commands; `@` mentions; steer, interrupt or
  queue while the agent works; copy, edit, rewind and fork; sub-agents and
  background work; find (⌘F) and the outline of prompts; the bar for a
  session open elsewhere
- Pages (`features/pages`): Search, History (restore), Import (sessions and
  projects), project menus and settings, Automations, Plugins and
  integrations, Settings (⌘,), Usage, the command palette (⌘K) and the
  shortcuts (⌘N ⌘T ⌘B ⌘1–9)
- Shell (`src/main`, `features/shell`): see [The shell](#the-shell)

Not yet: of the NSH app, the add-provider wizard, automation triggers and
probes, plugin pack and export, Codex's credit reset, `@` mentions of other
conversations and Esc twice to take back a message. Of the bridge: peer to
peer (iroh) for phones away from home (they come through the relay, an old
phone's first connection waits up to 8 s for it), a space's monthly cap, and
the usage and GitHub a phone asks this Mac for. The NSH app and this one
share `~/.sophon/bridge.json`: quit one before opening the other.

### Phones and hosts, tested against the NSH app

`npm run interop` builds `e2e/interop` (the NSH app's own `relay.rs` and
`sophon-push`, compiled as they are) and `../relay`, then runs them against
this app's bridge and client with a service and a relay of their own: a phone
pairing, listing projects over the LAN and through the relay, registering for
push; this app reaching a Mac of the NSH app; links and sealed values read the
same both ways. `node e2e/hosts.mjs` (after it) drives the page.
