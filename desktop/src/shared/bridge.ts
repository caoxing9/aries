// What the preload script hands the renderer (`window.aries`): the
// renderer talks to the service itself, over its WebSocket; the main
// process only finds it, starts it and does what needs the system.

import type { AppIconId } from '@aries/core/appIcons'
import type { BorrowBridge } from './borrow'
import type { HostsBridge } from './hosts'
import type { IslandAsk, IslandState, MenuBarSide } from './island'
import type { GithubAnswer, GithubOp } from './github'
import type { McpServer } from './mcp'
import type { EndpointModels } from './endpointModels'
import type { LocalModel } from './models'

export interface ComposerBridge {
  /** The models an agent keeps on this computer (Claude Code's catalog, Codex's), when it keeps a list. */
  localModels(provider: string): Promise<LocalModel[] | null>
  /** The Codex version that fetched the catalog Codex reads here. */
  codexCatalogClient(): Promise<string | null>
  /** Starts (or stops) macOS's dictation in the focused field. */
  dictate(stop?: boolean): Promise<boolean>
  /** A Terminal window running `claude /<command>` in `dir`. */
  runInTerminal(dir: string, command: string): Promise<boolean>
  mcpStatus(cwd: string): Promise<{ servers: McpServer[]; signIn: 'browser' | 'terminal' } | { error: string }>
  mcpSignIn(cwd: string, server: string): Promise<{ done: true } | { error: string } | { terminal: true }>
}

export interface ServiceEndpoint {
  /** `ws://127.0.0.1:<port>/ws` */
  url: string
  /** The local credential the service wrote for this run. */
  token: string
  /** The service's home directory. */
  home: string
}

export type EndpointResult = { ok: true; endpoint: ServiceEndpoint } | { ok: false; error: string }

/** `system` follows macOS. */
export type Appearance = 'system' | 'light' | 'dark'

/** Local editors Aries can open a workspace folder in. */
export type EditorId = 'cursor' | 'vscode' | 'zed' | 'finder'

/** What the window chrome depends on. */
export interface WindowState {
  /** In full screen there are no traffic lights to leave room for. */
  fullScreen: boolean
  focused: boolean
}

/**
 * The app's own update. `unsupported` in development and where the app
 * cannot replace itself (run from the disk image, or not signed).
 */
export type UpdateState =
  | { status: 'unsupported'; reason: string }
  | { status: 'idle'; checkedAt?: string }
  | { status: 'checking' }
  | { status: 'downloading'; version: string; percent: number }
  | {
      status: 'ready'
      version: string
      /** Its release notes (Markdown), when the feed has them. */
      notes?: string
      /** A newer release, downloading to be offered in its place. */
      fetching?: string
    }
  | { status: 'error'; message: string }

/** A release's changes, from its GitHub release: each pull request merged into it. */
export interface ReleaseNotes {
  version: string
  /** When it was published (ISO). */
  date?: string
  /** Each change's title (`fix(desktop): …`) and its pull request. */
  changes: { title: string; pr?: number }[]
}

/** A notification in the system's Notification Center. */
export interface SystemNotification {
  title: string
  body?: string
  /** Without the system's sound. */
  silent?: boolean
  /** Clicking it brings the window forward and opens this agent (`onNotificationClick`). */
  agentId?: string
  /** A later notification with the same tag replaces this one. */
  tag?: string
}

export interface AppInfo {
  name: string
  version: string
  packaged: boolean
}

/** How an agent's CLI was installed, by where its binary is (`src/main/settings.ts`). */
export type CliInstall =
  | { kind: 'claude-native' }
  | { kind: 'agy-native' }
  | { kind: 'brew-cask'; name: string }
  | { kind: 'brew-formula'; name: string }
  | { kind: 'npm'; name: string }

/** What Settings asks of the main process. */
export interface SettingsBridge {
  /** The font families installed on this Mac, and which are fixed-width. */
  fonts(): Promise<{ name: string; fixed: boolean }[]>
  /** The look's keys of `~/.aries/settings.json` (`SETTINGS_KEYS` in `src/main/settings.ts`). */
  file(): Promise<Record<string, unknown>>
  /** Those keys, each time the file is saved by someone other than Aries; returns the unsubscribe. */
  onFileChanged(listener: (keys: Record<string, unknown>) => void): () => void
  /** Sets those (`null`: takes one out); its other keys stay. */
  writeFile(patch: Record<string, unknown>): Promise<void>
  /** Opens it in the text editor. */
  openFile(): Promise<void>
  /** Opens `~/.aries/service/config.json` in the text editor. */
  openServiceConfig(): Promise<void>
  /** Shows the service's log in the Finder. */
  openLogs(): Promise<void>
  /** This Mac's home folder. */
  home(): Promise<string>
  /** The pictures of sent messages kept for phones: how many, and their size. */
  storage(): Promise<{ count: number; bytes: number }>
  clearPictures(): Promise<void>
  /** How the CLI at `path` was installed, the command that updates it, and its newest version that way. */
  agentCli(path: string): Promise<{ install: CliInstall | null; command: string | null; latest: string | null }>
  updateAgent(path: string): Promise<{ ok: true } | { ok: false; error: string }>
  /** The models an API endpoint lists, asked from this computer with that key. */
  endpointModels(base: 'claude' | 'codex', endpoint: string, key: string): Promise<EndpointModels>
  /** Claude Code's or Codex's own installer. */
  /** The config patch that points the service at a CLI it does not find (`unavailable`), or follows a desktop app's CLI; `null`: nothing to change. */
  cliPatch(
    provider: string,
    unavailable: boolean,
    command: unknown,
  ): Promise<{ patch: Record<string, unknown>; bin: string | null; inApp: boolean } | null>
}

export interface AriesBridge {
  /** Settings' questions to the main process. */
  settings: SettingsBridge
  platform: string
  /** Starts the service when it is not running, then reads where it listens. */
  endpoint(): Promise<EndpointResult>
  /** Opens a URL in the default browser (http, https and mailto only). */
  openExternal(url: string): Promise<void>
  /** Shows a file or folder in the Finder (File Explorer on Windows), picked in the folder it is in. */
  revealPath(path: string): Promise<void>
  /** Opens a workspace folder in a local editor (Cursor, VS Code, Zed) or, as `finder`, the system's file manager; false when it could not. */
  openInEditor?(path: string, editor: EditorId): Promise<boolean>
  /** Local code editors detected on this computer (in preference order). */
  detectedEditors?(): Promise<Exclude<EditorId, 'finder'>[]>
  /** Asks for a folder; `null` when the dialog was cancelled. */
  pickFolder(): Promise<string | null>

  /** The app's name and version. */
  appInfo(): Promise<AppInfo>
  /** Light, dark or the system's: for the window, its menus and `prefers-color-scheme`. */
  setAppearance(appearance: Appearance): void
  /** The Dock's icon while the app runs (`@aries/core/appIcons`). */
  setAppIcon(id: AppIconId): void
  /** The page's language, for the menu bar: Chinese or not. */
  setLanguage(zh: boolean): void
  /** Holds this Mac awake while its agents run (`on`: idle sleep held off; `display`: the screen on too), or lets it sleep (`off`). */
  setKeepAwake(mode: 'off' | 'on' | 'display'): void
  /** Awake with the lid closed (`power`: only plugged in; `always`), held only while `running`. */
  setLidAwake(mode: 'off' | 'power' | 'always', running: boolean): void
  /** Puts in place, once, with the user's admin password, what lets the app hold off lid sleep; whether it is. */
  lidSetup(): Promise<boolean>
  /** Whether that is in place. */
  lidReady(): Promise<boolean>
  /** How much the page is scaled (the text size): the traffic lights move to stay on the title bar row. */
  setZoom(zoom: number): void
  /** A line in the app's own log (`~/.aries/aries.log`). */
  log(level: 'INFO' | 'WARN' | 'ERROR', target: string, message: string): void
  /** Files an issue through Aries's relay, no GitHub account needed: its page, or why not. `withoutAttachments`: the relay was too old to take the files. */
  fileIssue(report: {
    title: string
    body: string
    label: string
    /** Screenshots, recordings, logs: kept by the relay and linked from the issue. */
    attachments?: { name: string; bytes: Uint8Array }[]
  }): Promise<{ ok: true; url: string; withoutAttachments?: boolean } | { ok: false; reason: string }>
  /** Quits the app. */
  quit(): void
  /** Opens conversation `agentId` in a window of its own; this one stays as it is. */
  openConversationWindow(agentId: string): void
  /** In the main window: a conversation's own window closed (`windowId` in its page). */
  onWindowClosed(listener: (windowId: string) => void): () => void
  windowState(): Promise<WindowState>
  onWindowState(listener: (state: WindowState) => void): () => void
  /** A page in the browser beside the conversation opened a link in a new window: it opens as a new browser tab (`background`: not shown). */
  onBrowserNewTab(listener: (tab: { url: string; background: boolean }) => void): () => void
  /**
   * A menu item was chosen, or its shortcut pressed: `id` is the id of a
   * registry command (`lib/registry.ts`). The ids are listed in
   * `src/main/menu.ts`.
   */
  onMenu(listener: (id: string) => void): () => void
  /** A `aries://` link was opened (a pairing link, …). Links that came before the first listener are given to it. */
  onOpenUrl(listener: (url: string) => void): () => void
  /** Shows a system notification. */
  notify(notification: SystemNotification): Promise<void>
  /** A notification with an agent was clicked; the window is in front by then. */
  onNotificationClick(listener: (agentId: string) => void): () => void
  /** The number on the Dock icon; 0 takes it away. */
  setBadge(count: number): void
  /** Versions, paths and the end of the service's log: text to paste into a report. */
  diagnostics(): Promise<string>
  /** The same, copied to the clipboard. Returns it. */
  copyDiagnostics(): Promise<string>
  updates: {
    state(): Promise<UpdateState>
    onState(listener: (state: UpdateState) => void): () => void
    /** Looks for an update now; the state says what was found. */
    check(): Promise<void>
    /** How often to look by itself, in minutes; 0, never (only `check`). */
    setEvery(minutes: number): void
    /** Quits, installs the downloaded update and opens the app again. */
    install(): void
    /** The releases after `from` up to `to`, newest first, from GitHub; `null` when they cannot be read. */
    changelog(from: string, to: string): Promise<ReleaseNotes[] | null>
  }
  /** Asks where to save a downloaded file and writes it there; its path, or `null` when cancelled. */
  saveDownload(name: string, data: Uint8Array): Promise<string | null>
  /** The version of the service this app carries (`aries-service --version`). */
  carriedServiceVersion(): Promise<string | null>
  /** Stops this Mac's service the page is connected to, for the carried one to start. */
  stopServiceForUpgrade(): Promise<{ ok: true } | { ok: false; error: string }>
  /** Pull requests, through this computer's `gh` (`src/main/github.ts`). */
  github(op: GithubOp): Promise<GithubAnswer>
  /** Claude Code sessions running in the background on this Mac (`claude agents --json`). */
  claudeBackgroundSessions(): Promise<string[]>
  /** Stops one there (`claude stop`); its conversation is kept. */
  claudeStop(session: string): Promise<{ ok: true } | { ok: false; error: string }>
  /** Aries's own Accessibility and Screen Recording grants, which computer use acts with (`src/main/computer.ts`). */
  computer?: {
    permissions(): Promise<ComputerPermissions>
    /** Asks for one (macOS's prompt, or its pane in System Settings); how they stand after. */
    ask(which: 'accessibility' | 'screenRecording'): Promise<ComputerPermissions>
    /** Brings up or puts away OpenSkydive's voice capsule (the downloaded app, else one installed on its own), or opens its page while it is off; whether it was there. */
    skydive?(): Promise<boolean>
    /** Whether OpenSkydive is on and downloaded (Aries does not carry it). */
    skydiveStatus?(): Promise<SkydiveStatus>
    /** Turns it on, downloading its app first when it is not here, or off (its capsule quits); rejects when the download fails. */
    skydiveEnable?(on: boolean): Promise<SkydiveStatus>
    /** Puts the newest release in place of the copy now, even mid-conversation; rejects when the download fails. */
    skydiveUpdate?(): Promise<SkydiveStatus>
    /** Called when it is turned on or off, or its download starts or ends; returns an unsubscribe. */
    onSkydiveChanged?(listener: (status: SkydiveStatus) => void): () => void
    /** OpenSkydive's settings (`openskydive config`); null where there is no OpenSkydive. */
    skydiveConfig?(): Promise<SkydiveConfig | null>
    /** Sets one: provider, voice, model.<provider>, endpoint.<local|custom>. */
    skydiveSet?(name: string, value: string): Promise<SkydiveConfig | null>
    /** Stores a model's key in the login keychain; an empty one removes it. */
    skydiveKey?(provider: SkydiveKeyed, key: string): Promise<SkydiveConfig | null>
    /** The model ids the server of `local` or `custom` offers; rejects with why it could not be asked. */
    skydiveModels?(provider: SkydiveListed): Promise<string[]>
    /** Called with the grants when one comes while Aries is behind System Settings; returns an unsubscribe. */
    onChanged?(listener: (grants: ComputerPermissions) => void): () => void
  }
  /** The composer's asks of the system (`src/main/composer.ts`). */
  composer?: ComposerBridge
  /** A dropped or pasted file's path on this Mac (`webUtils.getPathForFile`). */
  pathForFile?(file: File): string
  /** Phones paired with this Mac, other computers, and spaces. */
  hosts: HostsBridge
  borrow: BorrowBridge
  /** The island at the notch (`src/main/island.ts`): what it shows, and what is pressed on it. */
  island: {
    push(state: IslandState): void
    /** Shows the island, or takes it away (Settings › Notch). */
    setEnabled(on: boolean): void
    /** Shows Aries's mark in the menu bar (the island's popover under it), or takes it away (Settings › Notch). */
    setMenuBar(on: boolean): void
    /** Which side of the mark in the menu bar its counts go (Settings › Notch and menu bar). */
    setMenuBarSide(side: MenuBarSide): void
    /** A screen with a notch among this Mac's, and when that changes (a lid opened or closed): the island's default. */
    hasNotch(): Promise<boolean>
    onNotch(listener: (notch: boolean) => void): () => void
    onAsk(listener: (ask: IslandAsk) => void): () => void
  }
  /** This computer's session logs, and the spaces' monthly caps. */
  usage: UsageBridge
  /** Runs a command in a Terminal window on this Mac (a sign-in, Claude Code's `/limit-reset`). */
  runInTerminal(command: string): Promise<void>
  /** The files a conversation names, on this Mac. */
  files: {
    /** Whether each is there, a folder, and its size. */
    stat(paths: string[]): Promise<{ exists: boolean; dir: boolean; size: number }[]>
    /** Opens a file in its own app (`~/` the home folder); an error's words, or empty. */
    open(path: string): Promise<string>
  }
  /** A message's pictures: kept when it was sent (`~/.aries/sent-pictures`), else in the agents' own records. */
  pictures: {
    find(cwd: string, messageId: string, text: string): Promise<string[]>
    keep(messageId: string, text: string, pictures: string[]): Promise<void>
  }
  /** The size and time of each conversation's record in its agent's folder (`null`: not found). */
  followStamps(
    list: { provider: string; cwd: string; session: string }[],
  ): Promise<({ size: number; modified: number } | null)[]>
}

export interface UsageBridge {
  /** The session-log report, as JSON (`reportFromJson` in `shared/usage.ts`). */
  local(): Promise<Record<string, unknown>>
  /** Each shared space's cap (USD a month) by its home, and its month so far as last measured. */
  spaceLimits(): Promise<{ caps: Record<string, number>; spends: Record<string, { spent: number; cap: number }> }>
  /** Caps space `home` at `cap` USD a month; `null` lifts it. Measured again at once. */
  setSpaceCap(home: string, cap: number | null): Promise<void>
}

/** Whether OpenSkydive, the voice capsule, is on and on this Mac. */
export interface SkydiveStatus {
  enabled: boolean
  installed: boolean
  downloading: boolean
}

/** OpenSkydive's settings, as `openskydive config` prints them. */
export interface SkydiveConfig {
  /** `custom`: any other OpenAI-compatible server (OpenRouter, DeepSeek, Anthropic…). */
  provider: 'gemini' | 'openai' | 'local' | 'custom' | 'codex'
  /** The providers this OpenSkydive knows; absent from one before `custom` came. */
  providers?: SkydiveConfig['provider'][]
  voice: boolean
  /** Whether each model has a key (never the key itself). */
  keys: Partial<Record<SkydiveKeyed, boolean>>
  models: Partial<Record<SkydiveConfig['provider'], string>>
  /** The local server's address; empty for the default. */
  endpoint: string
  /** The servers of `local` and `custom`; absent from an older OpenSkydive. */
  endpoints?: { local: string; custom: string }
  /** Whether a Codex CLI is on this Mac (`codex`: the person's ChatGPT plan through it). */
  codex?: boolean
  version: string
}

/** The providers whose models can be listed: their server's, or Codex's. */
export type SkydiveListed = 'local' | 'custom' | 'codex'

/** The providers that take a key. */
export type SkydiveKeyed = 'gemini' | 'openai' | 'custom'

/** Whether computer use may act on this computer: a Mac asks for both grants. */
export interface ComputerPermissions {
  mac: boolean
  accessibility: boolean
  screenRecording: boolean
}
