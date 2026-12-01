// What the preload script hands the renderer (`window.sophon`): the
// renderer talks to the service itself, over its WebSocket; the main
// process only finds it, starts it and does what needs the system.

import type { HostsBridge } from './hosts'
import type { McpServer } from './mcp'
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
  | { status: 'ready'; version: string }
  | { status: 'error'; message: string }

/** A notification in the system's Notification Center. */
export interface SystemNotification {
  title: string
  body?: string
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

export interface SophonBridge {
  platform: string
  /** Starts the service when it is not running, then reads where it listens. */
  endpoint(): Promise<EndpointResult>
  /** Opens a URL in the default browser (http, https and mailto only). */
  openExternal(url: string): Promise<void>
  /** Shows a file or folder in the Finder. */
  revealPath(path: string): Promise<void>
  /** Asks for a folder; `null` when the dialog was cancelled. */
  pickFolder(): Promise<string | null>

  /** The app's name and version. */
  appInfo(): Promise<AppInfo>
  /** Light, dark or the system's: for the window, its menus and `prefers-color-scheme`. */
  setAppearance(appearance: Appearance): void
  /** The page's language, for the menu bar: Chinese or not. */
  setLanguage(zh: boolean): void
  /** Holds this Mac awake while its agents run (`on`: idle sleep held off; `display`: the screen on too), or lets it sleep (`off`). */
  setKeepAwake(mode: 'off' | 'on' | 'display'): void
  /** A line in the app's own log (`~/.sophon/sophon.log`). */
  log(level: 'INFO' | 'WARN' | 'ERROR', target: string, message: string): void
  /** Files an issue through Sophon's relay, no GitHub account needed: its page, or why not. */
  fileIssue(report: { title: string; body: string; label: string }): Promise<{ ok: true; url: string } | { ok: false; reason: string }>
  /** Quits the app. */
  quit(): void
  windowState(): Promise<WindowState>
  onWindowState(listener: (state: WindowState) => void): () => void
  /**
   * A menu item was chosen, or its shortcut pressed: `id` is the id of a
   * registry command (`lib/registry.ts`). The ids are listed in
   * `src/main/menu.ts`.
   */
  onMenu(listener: (id: string) => void): () => void
  /** A `sophon://` link was opened (a pairing link, …). Links that came before the first listener are given to it. */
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
    /** Quits, installs the downloaded update and opens the app again. */
    install(): void
  }
  /** Asks where to save a downloaded file and writes it there; its path, or `null` when cancelled. */
  saveDownload(name: string, data: Uint8Array): Promise<string | null>
  /** The version of the service this app carries (`sophon-service --version`). */
  carriedServiceVersion(): Promise<string | null>
  /** Stops this Mac's service the page is connected to, for the carried one to start. */
  stopServiceForUpgrade(): Promise<{ ok: true } | { ok: false; error: string }>
  /** Pull requests through this Mac's `gh`. */
  github: GithubBridge
  /** Claude Code sessions running in the background on this Mac (`claude agents --json`). */
  claudeBackgroundSessions(): Promise<string[]>
  /** Stops one there (`claude stop`); its conversation is kept. */
  claudeStop(session: string): Promise<{ ok: true } | { ok: false; error: string }>
  /** The composer's asks of the system (`src/main/composer.ts`). */
  composer?: ComposerBridge
  /** A dropped or pasted file's path on this Mac (`webUtils.getPathForFile`). */
  pathForFile?(file: File): string
  /** Phones paired with this Mac, other computers, and spaces. */
  hosts: HostsBridge
  /** The files a conversation names, on this Mac. */
  files: {
    /** Whether each is there, a folder, and its size. */
    stat(paths: string[]): Promise<{ exists: boolean; dir: boolean; size: number }[]>
    /** Opens a file in its own app (`~/` the home folder); an error's words, or empty. */
    open(path: string): Promise<string>
  }
  /** A message's pictures: kept when it was sent (`~/.sophon/sent-pictures`), else in the agents' own records. */
  pictures: {
    find(cwd: string, messageId: string, text: string): Promise<string[]>
    keep(messageId: string, text: string, pictures: string[]): Promise<void>
  }
  /** The size and time of each conversation's record in its agent's folder (`null`: not found). */
  followStamps(list: { provider: string; cwd: string; session: string }[]): Promise<({ size: number; modified: number } | null)[]>
  /** The files a conversation made, on this Mac (the Artifacts page). */
  artifacts: ArtifactsBridge
}

export type ArtifactResult<T = unknown> = ({ ok: true } & T) | { ok: false; error: string }

export interface ArtifactsBridge {
  /** A file's bytes, to show it (64 MB at most). */
  read(path: string): Promise<ArtifactResult<{ data: Uint8Array }>>
  /** Opens a file in its own app. */
  open(path: string): Promise<ArtifactResult>
  /** Shows a file in the Finder. */
  reveal(path: string): Promise<ArtifactResult>
}

/** What is asked of GitHub (`src/main/github.ts`, the NSH app's `src/github.rs`). */
export type GithubOp =
  /** The pull requests that involve the user in `state`; `roots`: the projects' folders, matched to their repositories. */
  | { op: 'inbox'; roots: string[]; state: 'open' | 'merged' | 'closed'; limit: number }
  | { op: 'view' | 'diff' | 'checks'; repo: string; number: number }
  | { op: 'act'; repo: string; number: number; action: 'merge' | 'squash' | 'rebase' | 'draft' | 'ready' | 'close' | 'reopen' }
  | { op: 'comment'; repo: string; number: number; body: string }
  /** The pull requests of the GitHub repository of folder `cwd`, all states. */
  | { op: 'repo_prs'; cwd: string }

export type GithubResult = { ok: true; value: Record<string, unknown> } | { ok: false; error: string }

/** Pull requests through this Mac's `gh`. */
export interface GithubBridge {
  run(op: GithubOp): Promise<GithubResult>
  /** The inbox's last answers, by `inbox:<state>` (`~/.sophon/github-inbox.json`). */
  cachedInbox(): Promise<Record<string, unknown>>
  /** The pull requests seen: `repo#number` → its `updatedAt` then (`~/.sophon/github-seen.json`). */
  seen(): Promise<Record<string, string>>
  setSeen(seen: Record<string, string>): Promise<void>
}


