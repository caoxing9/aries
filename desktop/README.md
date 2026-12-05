# Aries for the Mac (Electron)

The Mac app: an Electron client of `aries-service`, the Rust service in
`crates/aries-service`, over its WebSocket protocol. The phone app talks to
the same service through this app's LAN bridge or the relay.

```
aries-service (Rust)        ← unchanged
      ▲ WebSocket on 127.0.0.1, hello with the local credential
      │
desktop/
  src/main/        finds and starts the service (`daemon start`), reads its
                   address and token, opens folders and links; the window,
                   menu bar, notifications, `aries://` links, diagnostics
                   and updates
  src/preload/     `window.aries`: what the renderer may ask of the main process
  src/renderer/    React 19 + Tailwind 4: the whole UI, connected to the
                   service directly
```

## Develop

```sh
cargo build -p aries-service        # from the repository root, once
cd desktop
npm install
npm run dev                          # Electron with hot reload
```

`npm run typecheck`, `npm test` (Vitest) and `npm run build` run in CI on
every pull request, and so do the e2e suites and the interop tests (the
Desktop e2e job, on macOS).
`npm run e2e` and `npm run e2e:shell` run the built app on a throwaway home
(`e2e/harness.mjs`), with screenshots in `e2e/shots/`.

The app starts the service on `~/.aries/service`, the one the installed
Aries uses. **Use a throwaway home while developing**: the service adopts
`~/.paseo` on its first start and stops the Paseo daemons it finds.

```sh
ARIES_SERVICE_HOME=~/.aries-dev/service npm run dev
```

| Variable             | What it does                                                                                                                       |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ARIES_SERVICE_HOME` | The service's home (default `~/.aries/service`); `<dir>/service` also keeps the bridge's keys, paired devices and hosts in `<dir>` |
| `ARIES_DATA_DIR`     | Where the bridge's keys, paired devices and hosts are kept (default `~/.aries`)                                                    |
| `ARIES_SERVICE_BIN`  | The `aries-service` program to run                                                                                                 |
| `ARIES_SERVICE_DIR`  | A folder holding `aries-service`                                                                                                   |

Without these, the program is the one a packaged app carries, else
`../target/debug/aries-service`, else `../target/release/…`, else the first on
`PATH`.

## The shell

What makes it a Mac app, in `src/main/` and `features/shell/`:

- **Window**: `titleBarStyle: 'hidden'` with the traffic lights at
  (10, 14), centred on the 40px title bar row, `vibrancy: 'sidebar'`. The
  text size scales the whole page (`zoom` on its root) but not the traffic
  lights: the page tells its zoom (`setZoom`) and they move to stay on the
  row (`trafficLightsAt`). View › Zoom In / Zoom Out / Actual Size (⌘+ ⌘- ⌘0)
  change that text size, not Chromium's page zoom. The
  page is transparent where the sidebar is (`html.vibrant` in `styles.css`)
  and `<main>` is opaque. The sidebar toggle (⌘B) sits at the sidebar's
  right edge, or beside the traffic lights while it is hidden
  (`TitlebarControls`); Back (⌘[) and Forward (⌘]) are the menu's and the
  keys' (`store/shell.ts`); there are no buttons for them. With
  the sidebar hidden, a header at the window's top-left leaves
  `var(--titlebar-inset)` free on its left (`pl-[calc(var(--titlebar-inset,0px)+1rem)]`,
  as `WorkspaceView`'s does); in full screen the inset is smaller. The
  window's place is kept, one instance runs at a time, and the Dock icon
  opens the window again.
- **A conversation's own window**: "Open conversation in new window" (a
  row's menu, the title's, the palette) or a ⌘-click on a row. It opens over
  the window it came from, which stays as it is, with the sidebar and the
  panels put away and the composer focused; closed, it is gone, and none is
  opened again at the next launch. Each window is the whole app on its own
  connection, its view and panels its own (`lib/window.ts` says which one a
  page is in). What is done once for the app is the main window's alone
  (`isMainWindow`): notifications and the badge, keeping the Mac awake,
  sending what is queued, following records, updating the service, keeping
  the layout, `settings.json`. A conversation's draft, attachments, notes and
  queue, the settings and the sidebar's arrangement are every window's
  (`share`, `store/share.ts`), so closing one loses nothing. Test:
  `e2e/windows.mjs`.
- **Appearance**: `useSettings().appearance` sets `nativeTheme.themeSource`
  (and so `prefers-color-scheme`); it is kept so the next window opens in it.
- **Menu bar** (`src/main/menu.ts`): the system's items by role; the app's
  send `menu` with a registry command id, which the renderer of the window
  in front runs (`registerCommands` in `lib/registry.ts`):

  | Id                                   | Shortcut | Where                                                            | Registered by |
  | ------------------------------------ | -------- | ---------------------------------------------------------------- | ------------- |
  | `settings.open`                      | ⌘,       | Aries › Settings…                                                | Settings      |
  | `workspace.new`                      | ⌘N       | File › New Workspace                                             | shell         |
  | `conversation.new`                   | ⌘T       | File › New Conversation                                          | shell         |
  | `project.add`                        | ⇧⌘O      | File › Add Project…                                              | shell         |
  | `palette.open`                       | ⌘K       | View › Command Palette…                                          | the palette   |
  | `sidebar.toggle`                     | ⌘B       | View › Toggle Sidebar                                            | shell         |
  | `navigate.back` / `navigate.forward` | ⌘[ / ⌘]  | View › Back / Forward                                            | shell         |
  | `diagnostics.copy`                   |          | Help › Copy Diagnostics                                          | shell         |
  | `feedback.open`                      |          | Help › Report an Issue…                                          | shell         |
  | `app.quit`                           | ⌘Q       | Aries › Quit Aries (asked twice: "Press ⌘Q again to quit Aries") | shell         |

  On macOS a key reaches the page first: a feature that binds the same key
  itself and calls `preventDefault` keeps it, and the menu's item does not
  run a second time.

- **Notifications**: when an agent finishes, fails or asks for something
  (`notifyOnFinish`, `notifyOnAttention`), unless a window is focused on
  that agent; a click brings the main window forward and opens it. The Dock's
  badge counts the agents waiting for an answer.
- **Links**: `aries://` opens the app; `window.aries.onOpenUrl` gets the
  link (also the one that opened it). `aries://agent/<id>` and
  `aries://workspace/<id>` open what they name. Only a packaged app makes
  itself the scheme's handler.
- **Diagnostics**: `window.aries.diagnostics()` / `copyDiagnostics()` give
  the versions, the service program and home, and the last 200 lines of
  `service.log`, with the credential, keys and the home folder blanked.
- **Updates**: `window.aries.updates` (`state`, `onState`, `check`,
  `install`); the sidebar shows "Update to …" once one has downloaded, and
  Aries › Check for Updates… looks by hand.

## The frame

In `App.tsx`, `features/Sidebar.tsx`, `features/WorkspaceView.tsx`,
`features/NewWorkspace.tsx`, `features/Explorer.tsx` and `features/shell/`,
the lists' logic in `lib/sidebar.ts`:

- **Sidebar**: the host line (the connection's mark, the host's name, its
  menu: this Mac's spaces, other computers, Add host…, Pair a device…,
  rename or remove this host), New workspace, Search (⌘K), Automations;
  Pinned (workspaces and conversations pinned on their own), then Projects
  with Add project: each project folds and is dragged to reorder (kept in
  `store/layout.ts`), its + starts a new conversation in it (a draft row
  first in its list), its "…" has Project settings, Rename, Remove from
  Aries. A workspace with several conversations shows each as a row
  (eight, then "Show N more"); with one, its own row named by its newest
  conversation, with its labels' dots; a project's bare folder shows none.
  A row's mark at its end (a raised hand: needs you; Claude Code's working
  mark; a dot: finished unseen or failed); under the pointer, pin, archive
  and "…", a right-click's menu too (Pin, Mark as unread, Labels…, Recover
  files, Rename, Open conversation in new window, Archive workspace). With ⌘ held, the rows' ⌘1–9. The foot: Settings, Usage,
  History, "…" (Pull requests, Integrations, Plugins when those pages are
  registered as `inbox`, `integrations`, `extensions`/`plugins`; Feedback)
  and, while there is one, the update.
- **Home**: the workspace open last opens at launch and on switching host;
  with none, the new conversation opens by itself.
- **Workspace**: a 40px header (the open conversation's name, the
  registry's header items, the terminal and explorer toggles) beside the
  explorer, the terminals under both.
- **Explorer**: the registry's right panels (`artifacts`, `changes`,
  `browser`, `files`, in that order) opened as tabs, "+" for another, its
  toggle; none opened, a launcher with their shortcuts and badges.
  `openPanel`/`togglePanel` (`store/layout.ts`) show or close a panel there.
- **Notices** (`notify`, `store/notice.ts`): one at a time at the main
  surface's top, 8 s, with Undo after archiving; translated with `tn`
  (`i18n`).
- **Report an issue** (`features/shell/Feedback.tsx`): filed through
  Aries's relay (no GitHub account), or opened in GitHub.
- **`aries://prompt?text=&workspace=`** opens a draft (never sent);
  "Copy prompt link" in the palette.
- **The app's log**: `~/.aries/aries.log` (1 MB, then `aries.log.1`),
  in the diagnostics too. **Awake**: while an agent runs, as
  `useSettings().keepAwake` says (`off`, `on`, `display`). **Typing**:
  macOS's smart quotes, dashes, full stops and capitals off for the app.
  **Fonts**: `fontFamily`, `monoFontFamily` and `fontSize` (11–20) from
  `useSettings`, applied app-wide; `fontFamilies()` lists the installed ones.

## Package

```sh
cd desktop
npm run dist          # release service, then dist/Aries-<version>-mac-<arm64|x64>.{dmg,zip}, for this Mac
```

`scripts/stage-service.sh` builds `aries-service` in release mode and puts
it, with the plugins in `plugins/` that come with Aries, in
`build/service/`; electron-builder (`electron-builder.yml`) carries that into
`Aries.app/Contents/Resources/service/`, where the app looks first. No Node
is carried: the service runs the agents' CLIs, which it finds on the login
shell's `PATH`, in the usual install folders and inside the Claude and Codex
apps. `--universal` builds an arm64 and x86_64 service
in one binary (needs both targets: `rustup target add aarch64-apple-darwin
x86_64-apple-darwin`), for `npm run package -- --arm64 --x64`, as a release
does. Both in one run: it writes one `latest-mac.yml` with both zips.

Signing uses a "Developer ID Application" identity from the keychain, or
`CSC_LINK` (base64 .p12) and `CSC_KEY_PASSWORD`; every Mach-O file is signed
with the hardened runtime and `build/entitlements.mac.plist`, the service in
Resources too. Notarization runs when `APPLE_API_KEY` (path to the .p8),
`APPLE_API_KEY_ID` and `APPLE_API_ISSUER` are set. Without an identity, sign
ad hoc so the arm64 app opens (`--x64` on an Intel Mac):

```sh
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac --arm64 --publish never -c.mac.identity=-
node e2e/packaged.mjs      # opens it on a throwaway home: it must run the service it carries
```

Its bundle id is the one the app has always had (`dev.sophon.app`), so an
installed one takes it as an update. Its own data folder is
`~/Library/Application Support/dev.aries.desktop`; it shares `~/.aries`
with the service. An app from before the name moved its data, and itself
(`Sophon.app` → `Aries.app`), the first time it opened (`src/main/migrate.ts`).

## Release

As before: every merge to main is a release (`auto-release.yml` bumps the
version and starts `release.yml`). Its macOS job builds the release service
and this app, signs and notarizes it when the secrets are set
(`MACOS_CERT_P12`, `MACOS_CERT_PASSWORD`, `ASC_KEY_P8`, `ASC_KEY_ID`,
`ASC_ISSUER_ID`), and the release carries:

| File                                              | Who reads it                                |
| ------------------------------------------------- | ------------------------------------------- |
| `Aries-<v>-macos-{aarch64,x86_64}.dmg`            | People installing by hand                   |
| `Aries-<v>-macos-{aarch64,x86_64}.tar.gz`         | `install.sh`                                |
| `Aries-macos-{aarch64,x86_64}.tar.gz`             | The Homebrew cask                           |
| `Aries-<v>-mac-{arm64,x64}.zip`, `latest-mac.yml` | This app updating itself (electron-updater) |

The iOS job builds the phone app (Expo, in `mobile/`). An app updates itself only when it
is signed with a Developer ID (Squirrel checks the new app's signature
against its own); an ad hoc build says so in its update state.
`ARIES_UPDATE_URL=<folder URL>` points an app at another feed (a `dist/`
served locally) to try an update.

After an update the service it carries may be newer than the one still
running: once no agent runs and nothing has changed for 30 seconds, the app
stops the old one and its reconnect starts the carried one
(`features/shell/serviceUpgrade.ts`, `e2e/upgrade.mjs`).

## What is here

- Connection: start the service, hello with the local credential, reconnect
  with backoff, a banner while disconnected
- Sidebar: pinned workspaces, projects and their workspaces with status dots
  and diff stats; pin, rename, archive; add a project folder
- New workspace: project, local or worktree, agent, model, thinking and mode,
  first message, in one request
- Workspace: one tab per conversation, a new conversation tab (⌘T), rename and
  archive
- Conversation (`features/timeline`): live streaming, history paging upwards; a turn's work folded
  into one line ("Ran 3 commands, edited 2 files", the `toolCalls` setting:
  Quiet or Full), opened to its steps and each call to its detail; thoughts
  as one line; the changes and made-file cards; the live line at the end
  while the agent works; Markdown with Shiki, file paths as chips that open
  the file, links asked where they open (the browser beside the
  conversation, a `<webview>`, or the default one); notes on a reply's
  words; the turns' rail; a message's pictures kept in `~/.aries/sent-pictures`
  or found in the agents' records; conversations
  that go on outside Aries read again (`follow`); the Artifacts and Browser
  pages of the right panel; PDFs and media previewed
- Permission cards: tool (the service's actions: Allow, Always allow, Deny),
  plan, and questions with options and a free answer
- Composer (`features/composer`): a CodeMirror
  document with chips inline (pictures and files where they were pasted,
  dropped anywhere in the window or picked, sent as `[name]` where they
  stood; `@` paths and other conversations, whose words go after the
  message). Return sends, Shift/⌥/⌘+Return and ⌃J break the line, ⌃K takes
  the rest of it, Tab takes the suggested next message; while the agent
  works a message waits (the setting), the send-as menu or ⇧⌘Return send it
  another way; Esc stops the agent and holds the queue, again takes it back,
  twice takes the last message back. Under it: where the agent works, the
  T3-style model picker (stars, agents, search, reasoning, fast and other
  features; models read from what Claude Code and Codex keep on disk), the
  access mode and the context ring. Claude Code's interactive commands done
  Aries's way (`/model`, `/permissions`, `/clear`, `/resume`, `/usage`,
  `/status`, `/config`, `/memory`, `/mcp` with its servers and sign-in, the
  rest in a Terminal window); dictation is macOS's own (the main process
  starts it in the composer); a plan near its limit says so over it
- Devices & hosts (`src/main/bridge`, `features/hosts`): the LAN bridge,
  its place at the relay and push to paired phones, kept in
  `~/.aries/bridge.json`, `push.json` and `hosts.json`, so phones paired
  with an older version stay paired; the pairing QR code, a phone's
  request to pair, the devices connected and paired (a folder, remove,
  unpair all), the relay; spaces; other computers (nearby on the LAN, a
  pairing link, an address), the page's client reaching them through a
  loopback proxy that holds their keys

- Review (`features/review`): the explorer's Changes page
  (⇧⌘D), every changed file's diff live in one scroll; a diff tab (all
  changes, or one file from ⌘P) with Unified / Split, line and selection
  comments and a note sent to the agent as one review; git's commands in
  the palette (commit all, push, pull, switch branch, stash and pop, create
  or merge a pull request) and its sheets; the scripts menu in the header
- Tabs (`features/tabs`): the workspace's tab strip, shown while a file or a
  diff is open (the conversation last open, the files, the diff, a new
  chat, +), and the file or diff shown in place of the conversation
- Terminals and files (`features/terminal`): xterm.js terminals in the
  bottom panel (⌘J, ⌃`, ⇧⌃` a new one), the explorer's Files page (⇧⌘F)
  with its menu, a file as a tab: CodeMirror with a conflict-checked save
  (⌘S), pictures, PDFs, video and sound shown as they are, downloads; ⌘W
  closes the file, diff or terminal the keyboard is in
- Conversation (`features/conversation`): copy, edit, rewind and fork; sub-agents and
  background work; find (⌘F) and the outline of prompts; the bar for a
  session open elsewhere
- Pages (`features/pages`): Search, History (restore), Import (sessions and
  projects), project menus and settings, Automations (triggers, commands,
  templates), Integrations and Plugins (hand on, take in), pull requests,
  Usage, the command palette (⌘K) and the shortcuts (⌘N ⌘T ⌘B ⌘1–9), and
  Settings (⌘,): General, Appearance (themes, accent,
  background, fonts, text size, width, compact, `~/.aries/settings.json`),
  Agents & models (each provider's sign-in, colour, models and their order,
  favourites and visibility; updating, installing and adding providers; the
  default and text-generation models), Connections (pairing, relay, this
  Mac's service, spaces, devices), Service and Maintenance. The main
  process's part is `src/main/settings.ts`: how an agent's CLI was installed
  and its update, the CLIs the service does not find (inside the Claude and
  Codex apps), the installed fonts
- Shell (`src/main`, `features/shell`): see [The shell](#the-shell)

Usage reads this Mac's Claude Code and Codex session logs in the main
process (`src/main/usageScan.ts`), and a shared
space's monthly cap (`~/.aries/space-limits.json`) is measured there too:
the bridge refuses a capped space's new messages from its devices.

Peer to peer (iroh, `src/main/bridge/p2p.ts`): the bridge runs `aries-p2p`
(`crates/aries-p2p`, staged beside the service) with the endpoint key it
keeps in `bridge.json` (`p2p`, the one Sophon made), at home on the relay
server's own relay for peer to peer (its `/p2p`) or else Aries's
(`https://47.119.154.134:3443`). Each session a device opens there is handed
to a loopback listener of the bridge's and served as the LAN's are (the same
handshake and token). Pairing links name the endpoint (`p2p=`, `p2pRelay=`),
and a device that says `"p2p": true` with its token is told it
(`aries_bridge_p2p`) before anything of the service's. A device tries the
LAN, then the relay when its pairing has one, and peer to peer only after
those. Settings › Devices says which devices came peer to peer.
Away from the LAN, a session's long text is deflated before it is sealed and
every record travels as binary, when both ends offer it in the handshake
(`@aries/bridge/channel`); on the LAN, and with an app not updated yet, records
are as they were. A device the bridge refuses (a revoked token, an app from
before Aries) is told so (`hello.rejected`) and kept waiting a minute before
it is let go, so that one which tries again at once does not come twice a
second; `aries.log` names it, once an hour. A phone's GitHub (its pull requests) is this Mac's `gh`
(`aries_github_request`, `src/main/github.ts`).

### Phones and hosts, tested against the earlier phone app's code

`npm run interop` builds `e2e/interop` (the earlier phone app's `relay.rs`, kept there as it was for phones not updated yet, and
`aries-push`, compiled as they are) and `../relay`, then runs them against
this app's bridge and client with a service and a relay of their own: a phone
pairing, listing projects over the LAN and through the relay, registering for
push; links and sealed values read the
same both ways. `node e2e/hosts.mjs` (after it) drives the page.
