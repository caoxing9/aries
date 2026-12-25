import type { AppIconId } from '@aries/core/appIcons'
import type { BorrowBridge } from './borrow'
import type { HostsBridge } from './hosts'
import type { IslandAsk, IslandState, MenuBarSide } from './island'
import type { GithubAnswer, GithubOp } from './github'
import type { McpServer } from './mcp'
import type { EndpointModels } from './endpointModels'
import type { LocalModel } from './models'

export interface ComposerBridge {
  localModels(provider: string): Promise<LocalModel[] | null>
  codexCatalogClient(): Promise<string | null>
  dictate(stop?: boolean): Promise<boolean>
  runInTerminal(dir: string, command: string): Promise<boolean>
  mcpStatus(cwd: string): Promise<{ servers: McpServer[]; signIn: 'browser' | 'terminal' } | { error: string }>
  mcpSignIn(cwd: string, server: string): Promise<{ done: true } | { error: string } | { terminal: true }>
}

export interface ServiceEndpoint {
  url: string
  token: string
  home: string
}

export type EndpointResult = { ok: true; endpoint: ServiceEndpoint } | { ok: false; error: string }

export type Appearance = 'system' | 'light' | 'dark'

export type EditorId = 'cursor' | 'vscode' | 'zed' | 'finder'

export interface WindowState {
  fullScreen: boolean
  focused: boolean
}

export type UpdateState =
  | { status: 'unsupported'; reason: string }
  | { status: 'idle'; checkedAt?: string }
  | { status: 'checking' }
  | { status: 'downloading'; version: string; percent: number }
  | {
      status: 'ready'
      version: string
      notes?: string
      fetching?: string
    }
  | { status: 'error'; message: string }

export interface ReleaseNotes {
  version: string
  date?: string
  changes: { title: string; pr?: number }[]
}

export interface SystemNotification {
  title: string
  body?: string
  silent?: boolean
  agentId?: string
  tag?: string
}

export interface AppInfo {
  name: string
  version: string
  packaged: boolean
}

export type CliInstall =
  | { kind: 'claude-native' }
  | { kind: 'agy-native' }
  | { kind: 'brew-cask'; name: string }
  | { kind: 'brew-formula'; name: string }
  | { kind: 'npm'; name: string }

export interface SettingsBridge {
  fonts(): Promise<{ name: string; fixed: boolean }[]>
  file(): Promise<Record<string, unknown>>
  onFileChanged(listener: (keys: Record<string, unknown>) => void): () => void
  writeFile(patch: Record<string, unknown>): Promise<void>
  openFile(): Promise<void>
  openServiceConfig(): Promise<void>
  openLogs(): Promise<void>
  home(): Promise<string>
  storage(): Promise<{ count: number; bytes: number }>
  clearPictures(): Promise<void>
  agentCli(path: string): Promise<{ install: CliInstall | null; command: string | null; latest: string | null }>
  updateAgent(path: string): Promise<{ ok: true } | { ok: false; error: string }>
  endpointModels(base: 'claude' | 'codex', endpoint: string, key: string): Promise<EndpointModels>
  cliPatch(
    provider: string,
    unavailable: boolean,
    command: unknown,
  ): Promise<{ patch: Record<string, unknown>; bin: string | null; inApp: boolean } | null>
}

export interface AriesBridge {
  settings: SettingsBridge
  platform: string
  endpoint(): Promise<EndpointResult>
  openExternal(url: string): Promise<void>
  revealPath(path: string): Promise<void>
  openInEditor?(path: string, editor: EditorId): Promise<boolean>
  detectedEditors?(): Promise<Exclude<EditorId, 'finder'>[]>
  pickFolder(): Promise<string | null>

  appInfo(): Promise<AppInfo>
  setAppearance(appearance: Appearance): void
  setAppIcon(id: AppIconId): void
  setLanguage(zh: boolean): void
  setKeepAwake(mode: 'off' | 'on' | 'display'): void
  setLidAwake(mode: 'off' | 'power' | 'always', running: boolean): void
  lidSetup(): Promise<boolean>
  lidReady(): Promise<boolean>
  setZoom(zoom: number): void
  log(level: 'INFO' | 'WARN' | 'ERROR', target: string, message: string): void
  fileIssue(report: {
    title: string
    body: string
    label: string
    attachments?: { name: string; bytes: Uint8Array }[]
  }): Promise<{ ok: true; url: string; withoutAttachments?: boolean } | { ok: false; reason: string }>
  quit(): void
  openConversationWindow(agentId: string): void
  onWindowClosed(listener: (windowId: string) => void): () => void
  windowState(): Promise<WindowState>
  onWindowState(listener: (state: WindowState) => void): () => void
  onBrowserNewTab(listener: (tab: { url: string; background: boolean }) => void): () => void
  onMenu(listener: (id: string) => void): () => void
  onOpenUrl(listener: (url: string) => void): () => void
  notify(notification: SystemNotification): Promise<void>
  onNotificationClick(listener: (agentId: string) => void): () => void
  setBadge(count: number): void
  diagnostics(): Promise<string>
  copyDiagnostics(): Promise<string>
  updates: {
    state(): Promise<UpdateState>
    onState(listener: (state: UpdateState) => void): () => void
    check(): Promise<void>
    setEvery(minutes: number): void
    install(): void
    changelog(from: string, to: string): Promise<ReleaseNotes[] | null>
  }
  saveDownload(name: string, data: Uint8Array): Promise<string | null>
  carriedServiceVersion(): Promise<string | null>
  stopServiceForUpgrade(): Promise<{ ok: true } | { ok: false; error: string }>
  github(op: GithubOp): Promise<GithubAnswer>
  claudeBackgroundSessions(): Promise<string[]>
  claudeStop(session: string): Promise<{ ok: true } | { ok: false; error: string }>
  computer?: {
    permissions(): Promise<ComputerPermissions>
    ask(which: 'accessibility' | 'screenRecording'): Promise<ComputerPermissions>
    skydive?(): Promise<boolean>
    skydiveStatus?(): Promise<SkydiveStatus>
    skydiveEnable?(on: boolean): Promise<SkydiveStatus>
    skydiveUpdate?(): Promise<SkydiveStatus>
    onSkydiveChanged?(listener: (status: SkydiveStatus) => void): () => void
    skydiveConfig?(): Promise<SkydiveConfig | null>
    skydiveSet?(name: string, value: string): Promise<SkydiveConfig | null>
    skydiveKey?(provider: SkydiveKeyed, key: string): Promise<SkydiveConfig | null>
    skydiveModels?(provider: SkydiveListed): Promise<string[]>
    onChanged?(listener: (grants: ComputerPermissions) => void): () => void
  }
  composer?: ComposerBridge
  pathForFile?(file: File): string
  hosts: HostsBridge
  borrow: BorrowBridge
  island: {
    push(state: IslandState): void
    setEnabled(on: boolean): void
    setMenuBar(on: boolean): void
    setMenuBarSide(side: MenuBarSide): void
    hasNotch(): Promise<boolean>
    onNotch(listener: (notch: boolean) => void): () => void
    onAsk(listener: (ask: IslandAsk) => void): () => void
  }
  usage: UsageBridge
  runInTerminal(command: string): Promise<void>
  files: {
    stat(paths: string[]): Promise<{ exists: boolean; dir: boolean; size: number }[]>
    open(path: string): Promise<string>
  }
  pictures: {
    find(cwd: string, messageId: string, text: string): Promise<string[]>
    keep(messageId: string, text: string, pictures: string[]): Promise<void>
  }
  followStamps(
    list: { provider: string; cwd: string; session: string }[],
  ): Promise<({ size: number; modified: number } | null)[]>
}

export interface UsageBridge {
  local(): Promise<Record<string, unknown>>
  spaceLimits(): Promise<{ caps: Record<string, number>; spends: Record<string, { spent: number; cap: number }> }>
  setSpaceCap(home: string, cap: number | null): Promise<void>
}

export interface SkydiveStatus {
  supported: boolean
  enabled: boolean
  installed: boolean
  downloading: boolean
}

export interface SkydiveConfig {
  provider: 'gemini' | 'openai' | 'local' | 'custom' | 'codex'
  providers?: SkydiveConfig['provider'][]
  voice: boolean
  keys: Partial<Record<SkydiveKeyed, boolean>>
  models: Partial<Record<SkydiveConfig['provider'], string>>
  endpoint: string
  endpoints?: { local: string; custom: string }
  codex?: boolean
  version: string
}

export type SkydiveListed = 'local' | 'custom' | 'codex'

export type SkydiveKeyed = 'gemini' | 'openai' | 'custom'

export interface ComputerPermissions {
  mac: boolean
  accessibility: boolean
  screenRecording: boolean
}
