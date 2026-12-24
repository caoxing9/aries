import { contextBridge, ipcRenderer, type IpcRendererEvent, webUtils } from 'electron'
import type {
  AriesBridge,
  ComputerPermissions,
  SettingsBridge,
  SkydiveStatus,
  UpdateState,
  WindowState,
} from '../shared/bridge'
import type { BorrowBridge } from '../shared/borrow'
import type { HostsBridge, HostsEvent } from '../shared/hosts'
import type { IslandAsk } from '../shared/island'

/** A listener on a channel the main process sends to; returns the unsubscribe. */
function on<T>(channel: string, listener: (value: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, value: T) => listener(value)
  ipcRenderer.on(channel, handler)
  return () => {
    ipcRenderer.removeListener(channel, handler)
  }
}

// `aries://` links. Main holds those that come before this page loads and
// hands them over when asked; those that come before anyone listens wait
// here, and go to every listener that subscribes in the first seconds (the
// features listening at start-up), then are let go.
const linkListeners = new Set<(url: string) => void>()
let early: string[] = []
let earlyUntil = 0
function deliverLink(url: string): void {
  if (linkListeners.size) linkListeners.forEach((listener) => listener(url))
  else early.push(url)
}
ipcRenderer.on('app:open-url', (_event, url: string) => deliverLink(url))
void ipcRenderer.invoke('app:pending-urls').then((urls: string[]) => urls.forEach(deliverLink))

const call =
  (channel: string) =>
  (...args: unknown[]) =>
    ipcRenderer.invoke(channel, ...args)

/** Phones, other computers and spaces (`src/main/bridge`). */
const hosts = {
  state: call('hosts:state'),
  endpoint: call('hosts:endpoint'),
  switchTo: call('hosts:switch'),
  add: call('hosts:add'),
  rename: call('hosts:rename'),
  trust: call('hosts:trust'),
  remove: call('hosts:remove'),
  renameMySpace: call('hosts:renameMySpace'),
  createSpace: call('hosts:createSpace'),
  devices: call('hosts:devices'),
  pairing: call('hosts:pairing'),
  answerPairing: call('hosts:answerPairing'),
  pendingPairRequest: call('hosts:pendingPairRequest'),
  disconnect: call('hosts:disconnect'),
  revoke: call('hosts:revoke'),
  revokeAll: call('hosts:revokeAll'),
  renameDevice: call('hosts:renameDevice'),
  setFolder: call('hosts:setFolder'),
  relay: call('hosts:relay'),
  setRelay: call('hosts:setRelay'),
  nearby: call('hosts:nearby'),
  pairNearby: call('hosts:pairNearby'),
  cancelPairNearby: call('hosts:cancelPairNearby'),
  connectPrefer: call('hosts:connectPrefer'),
  setConnectPrefer: call('hosts:setConnectPrefer'),
  localService: call('hosts:localService'),
  setLocalService: call('hosts:setLocalService'),
  onEvent: (listener: (event: HostsEvent) => void) => on<HostsEvent>('hosts:event', listener),
} as HostsBridge

/** What Settings asks of the main process (`src/main/settings.ts`). */
const settings = {
  fonts: call('settings:fonts'),
  file: call('settings:file'),
  writeFile: call('settings:writeFile'),
  openFile: call('settings:openFile'),
  openServiceConfig: call('settings:openServiceConfig'),
  onFileChanged: (listener: (keys: Record<string, unknown>) => void) =>
    on<Record<string, unknown>>('settings:fileChanged', listener),
  openLogs: call('settings:openLogs'),
  home: call('settings:home'),
  storage: call('settings:storage'),
  clearPictures: call('settings:clearPictures'),
  agentCli: call('settings:agentCli'),
  updateAgent: call('settings:updateAgent'),
  endpointModels: call('settings:endpointModels'),
  cliPatch: call('settings:cliPatch'),
} as SettingsBridge

/** Agents of other computers on folders of this one (`src/main/borrow`). */
const borrow = {
  open: call('borrow:open'),
  list: call('borrow:list'),
  close: call('borrow:close'),
  asks: call('borrow:asks'),
  answer: call('borrow:answer'),
  setUnasked: call('borrow:setUnasked'),
  onChanged: (listener: () => void) => on<void>('borrow:changed', listener),
} as BorrowBridge

const bridge: AriesBridge = {
  borrow,
  settings,
  platform: process.platform,
  endpoint: () => ipcRenderer.invoke('service:endpoint'),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  revealPath: (path) => ipcRenderer.invoke('shell:revealPath', path),
  openInEditor: (path, editor) => ipcRenderer.invoke('shell:openInEditor', path, editor),
  detectedEditors: () => ipcRenderer.invoke('shell:detectedEditors'),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),

  appInfo: () => ipcRenderer.invoke('app:info'),
  setAppearance: (appearance) => ipcRenderer.send('app:appearance', appearance),
  setAppIcon: (id) => ipcRenderer.send('app:icon', id),
  setLanguage: (zh) => ipcRenderer.send('app:language', zh),
  setKeepAwake: (mode) => ipcRenderer.send('app:keepAwake', mode),
  setLidAwake: (mode, running) => ipcRenderer.send('app:lidAwake', mode, running),
  lidSetup: () => ipcRenderer.invoke('app:lidSetup'),
  lidReady: () => ipcRenderer.invoke('app:lidReady'),
  setZoom: (zoom) => ipcRenderer.send('window:zoom', zoom),
  log: (level, target, message) => ipcRenderer.send('applog:write', level, target, message),
  fileIssue: (report) => ipcRenderer.invoke('feedback:file', report),
  quit: () => ipcRenderer.send('app:quit'),
  openConversationWindow: (agentId) => ipcRenderer.send('window:conversation', agentId),
  onWindowClosed: (listener) => on<string>('window:closed', listener),
  windowState: () => ipcRenderer.invoke('window:state'),
  onWindowState: (listener) => on<WindowState>('window:state', listener),
  onBrowserNewTab: (listener) => on<{ url: string; background: boolean }>('browser:new-tab', listener),
  onMenu: (listener) => on<string>('menu', listener),
  onOpenUrl: (listener) => {
    linkListeners.add(listener)
    if (early.length) {
      earlyUntil ||= Date.now() + 3000
      if (Date.now() < earlyUntil) early.forEach(listener)
      else early = []
    }
    return () => {
      linkListeners.delete(listener)
    }
  },
  notify: (notification) => ipcRenderer.invoke('notify:show', notification),
  onNotificationClick: (listener) => on<string>('notify:click', listener),
  setBadge: (count) => ipcRenderer.send('app:badge', count),
  diagnostics: () => ipcRenderer.invoke('diagnostics:collect'),
  copyDiagnostics: () => ipcRenderer.invoke('diagnostics:copy'),
  updates: {
    state: () => ipcRenderer.invoke('updates:state'),
    onState: (listener) => on<UpdateState>('updates:state', listener),
    check: () => ipcRenderer.invoke('updates:check'),
    setEvery: (minutes) => ipcRenderer.send('updates:every', minutes),
    install: () => ipcRenderer.send('updates:install'),
    changelog: (from, to) => ipcRenderer.invoke('updates:changelog', from, to),
  },
  carriedServiceVersion: () => ipcRenderer.invoke('service:carriedVersion'),
  stopServiceForUpgrade: () => ipcRenderer.invoke('service:stopForUpgrade'),
  saveDownload: (name, data) => ipcRenderer.invoke('files:saveDownload', name, data),
  github: (op) => ipcRenderer.invoke('github:run', op),
  claudeBackgroundSessions: () => ipcRenderer.invoke('claude:backgroundSessions'),
  claudeStop: (session) => ipcRenderer.invoke('claude:stop', session),
  computer: {
    permissions: () => ipcRenderer.invoke('computer:permissions'),
    ask: (which) => ipcRenderer.invoke('computer:ask', which),
    skydive: () => ipcRenderer.invoke('computer:skydive'),
    skydiveStatus: () => ipcRenderer.invoke('computer:skydiveStatus'),
    skydiveEnable: (on) => ipcRenderer.invoke('computer:skydiveEnable', on),
    skydiveUpdate: () => ipcRenderer.invoke('computer:skydiveUpdate'),
    onSkydiveChanged: (listener) => on<SkydiveStatus>('computer:skydiveChanged', listener),
    skydiveConfig: () => ipcRenderer.invoke('computer:skydiveConfig'),
    skydiveSet: (name, value) => ipcRenderer.invoke('computer:skydiveSet', name, value),
    skydiveKey: (provider, key) => ipcRenderer.invoke('computer:skydiveKey', provider, key),
    skydiveModels: (provider) => ipcRenderer.invoke('computer:skydiveModels', provider),
    onChanged: (listener) => on<ComputerPermissions>('computer:permissionsChanged', listener),
  },
  usage: {
    local: () => ipcRenderer.invoke('usage:local'),
    spaceLimits: () => ipcRenderer.invoke('usage:spaceLimits'),
    setSpaceCap: (home, cap) => ipcRenderer.invoke('usage:setSpaceCap', home, cap),
  },
  runInTerminal: (command) => ipcRenderer.invoke('shell:runInTerminal', command),
  composer: {
    localModels: (provider) => ipcRenderer.invoke('composer:localModels', provider),
    codexCatalogClient: () => ipcRenderer.invoke('composer:codexCatalogClient'),
    dictate: (stop) => ipcRenderer.invoke('composer:dictate', stop === true),
    runInTerminal: (dir, command) => ipcRenderer.invoke('composer:runInTerminal', dir, command),
    mcpStatus: (cwd) => ipcRenderer.invoke('composer:mcpStatus', cwd),
    mcpSignIn: (cwd, server) => ipcRenderer.invoke('composer:mcpSignIn', cwd, server),
  },
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },
  files: {
    stat: (paths) => ipcRenderer.invoke('files:stat', paths),
    open: (path) => ipcRenderer.invoke('shell:openPath', path),
  },
  pictures: {
    find: (cwd, messageId, text) => ipcRenderer.invoke('pictures:find', cwd, messageId, text),
    keep: (messageId, text, pictures) => ipcRenderer.invoke('pictures:keep', messageId, text, pictures),
  },
  followStamps: (list) => ipcRenderer.invoke('follow:stamps', list),
  hosts,
  island: {
    push: (state) => ipcRenderer.send('island:push', state),
    setEnabled: (on) => ipcRenderer.send('island:enabled', on),
    setMenuBar: (on) => ipcRenderer.send('island:menuBar', on),
    setMenuBarSide: (side) => ipcRenderer.send('island:menuBarSide', side),
    hasNotch: () => ipcRenderer.invoke('island:hasNotch'),
    onNotch: (listener) => on<boolean>('island:notch', listener),
    onAsk: (listener) => on<IslandAsk>('island:ask', listener),
  },
}

contextBridge.exposeInMainWorld('aries', bridge)
