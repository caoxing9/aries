import { join } from 'node:path'
import { app, autoUpdater, BrowserWindow, nativeTheme, type Rectangle, screen, shell, type WebContents } from 'electron'
import type { WindowState } from '../shared/bridge'
import { readPrefs, type WindowBounds, writePrefs } from './prefs'

const mac = process.platform === 'darwin'

export const TRAFFIC_LIGHTS = { x: 10, y: 14 }

let pageZoom = 1

export function trafficLightsAt(zoom: number): { x: number; y: number } {
  return { x: TRAFFIC_LIGHTS.x, y: Math.round(TRAFFIC_LIGHTS.y + 20 * (zoom - 1)) }
}

export function setPageZoom(window: BrowserWindow, zoom: number): void {
  if (!Number.isFinite(zoom) || zoom < 0.5 || zoom > 2) return
  pageZoom = zoom
  if (!window.isDestroyed()) window.webContents.setZoomFactor(zoom)
  if (mac && !window.isDestroyed()) window.setWindowButtonPosition(trafficLightsAt(zoom))
}

const DEFAULT_SIZE = { width: 1280, height: 820 }
const MIN_SIZE = { width: 760, height: 520 }

const CONVERSATION_WIDTH = 960
const CONVERSATION_STEP = 32
const MAX_PENDING_SENDS = 64

let main: BrowserWindow | null = null
const conversations = new Set<BrowserWindow>()
const pendingSends = new WeakMap<WebContents, { channel: string; args: unknown[] }[]>()

let quitting = false
let quitHooksRegistered = false

function ensureQuitHooks(): void {
  if (quitHooksRegistered) return
  quitHooksRegistered = true
  app.on('before-quit', () => {
    quitting = true
  })
  autoUpdater.on('before-quit-for-update', () => {
    quitting = true
  })
}

export function mainWindow(): BrowserWindow | null {
  return main && !main.isDestroyed() ? main : null
}

export function windowState(window: BrowserWindow): WindowState {
  return { fullScreen: window.isFullScreen(), focused: window.isFocused() }
}

function restoredBounds(): WindowBounds {
  const saved = readPrefs().window
  if (!saved || saved.width < MIN_SIZE.width || saved.height < MIN_SIZE.height) return DEFAULT_SIZE
  if (saved.x === undefined || saved.y === undefined) return { ...DEFAULT_SIZE, ...saved, x: undefined, y: undefined }
  const rect: Rectangle = { x: saved.x, y: saved.y, width: saved.width, height: saved.height }
  const visible = screen.getAllDisplays().some(({ workArea: a }) => {
    const overlapX = Math.min(rect.x + rect.width, a.x + a.width) - Math.max(rect.x, a.x)
    const overlapY = Math.min(rect.y + 40, a.y + a.height) - Math.max(rect.y, a.y)
    return overlapX >= 120 && overlapY >= 20
  })
  return visible ? saved : { width: saved.width, height: saved.height }
}

function keepBounds(window: BrowserWindow): void {
  if (window.isDestroyed()) return
  const fullScreen = window.isFullScreen()
  const maximized = window.isMaximized()
  const { x, y, width, height } = fullScreen || maximized ? window.getNormalBounds() : window.getBounds()
  writePrefs({ window: { x, y, width, height, maximized, fullScreen } })
}

function createWindow(bounds: WindowBounds): BrowserWindow {
  ensureQuitHooks()
  const window = new BrowserWindow({
    ...bounds,
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    show: false,
    title: 'Aries',
    ...(mac
      ? {
          titleBarStyle: 'hidden' as const,
          trafficLightPosition: trafficLightsAt(pageZoom),
          vibrancy: 'sidebar' as const,
          visualEffectState: 'followWindow' as const,
          backgroundColor: '#00000000',
        }
      : { backgroundColor: nativeTheme.shouldUseDarkColors ? '#262624' : '#faf9f5' }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
      webviewTag: true,
      plugins: true,
    },
  })

  window.once('ready-to-show', () => {
    if (bounds.maximized) window.maximize()
    if (process.env.ARIES_E2E) showForTests(window)
    else window.show()
    if (bounds.fullScreen) window.setFullScreen(true)
  })

  const sendState = () => {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('window:state', windowState(window))
    }
  }
  for (const event of ['enter-full-screen', 'leave-full-screen', 'focus', 'blur', 'hide', 'show'] as const) {
    window.on(event as 'focus', sendState)
  }

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== window.webContents.getURL()) {
      event.preventDefault()
      if (/^https?:/.test(url)) void shell.openExternal(url)
    }
  })

  window.webContents.on('will-attach-webview', (event, prefs, params) => {
    delete prefs.preload
    prefs.nodeIntegration = false
    prefs.nodeIntegrationInSubFrames = false
    prefs.contextIsolation = true
    prefs.sandbox = true
    prefs.webSecurity = true
    if (!/^(https?:|about:blank)/i.test(params.src ?? '')) event.preventDefault()
  })
  window.webContents.on('did-attach-webview', (_event, guest) => {
    guest.setWindowOpenHandler(({ url, disposition }) => {
      if (/^https?:/.test(url) && !window.isDestroyed() && !window.webContents.isDestroyed())
        window.webContents.send('browser:new-tab', { url, background: disposition === 'background-tab' })
      return { action: 'deny' }
    })
    guest.on('will-navigate', (event, url) => {
      if (!/^(https?:|about:blank)/i.test(url)) event.preventDefault()
    })
  })
  return window
}

function loadPage(window: BrowserWindow, query: Record<string, string> = {}): void {
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    const url = new URL(process.env.ELECTRON_RENDERER_URL)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
    void window.loadURL(url.href)
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'), { query })
  }
}

export function createMainWindow(): BrowserWindow {
  const window = createWindow(restoredBounds())
  main = window

  let timer: NodeJS.Timeout | undefined
  const keepSoon = () => {
    clearTimeout(timer)
    timer = setTimeout(() => keepBounds(window), 400)
  }
  for (const event of ['resize', 'move', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'] as const) {
    window.on(event as 'resize', keepSoon)
  }
  window.on('close', (event) => {
    clearTimeout(timer)
    keepBounds(window)
    if (process.platform !== 'darwin' || quitting || process.env.ARIES_E2E) return
    event.preventDefault()
    if (window.isFullScreen()) {
      window.once('leave-full-screen', () => window.hide())
      window.setFullScreen(false)
    } else window.hide()
  })
  window.on('closed', () => {
    if (main === window) main = null
    for (const other of conversations) if (!other.isDestroyed()) other.close()
  })

  loadPage(window)
  return window
}

function conversationBounds(from: BrowserWindow | null): Rectangle {
  const near = from?.getNormalBounds()
  const { workArea: area } = near ? screen.getDisplayMatching(near) : screen.getPrimaryDisplay()
  const width = Math.min(CONVERSATION_WIDTH, area.width)
  const height = Math.min(near?.height ?? DEFAULT_SIZE.height, area.height)
  const step = CONVERSATION_STEP * (conversations.size + 1)
  const within = (at: number, start: number, room: number) => Math.round(Math.max(start, Math.min(at, start + room)))
  return {
    x: within((near?.x ?? area.x) + step, area.x, area.width - width),
    y: within((near?.y ?? area.y) + step, area.y, area.height - height),
    width,
    height,
  }
}

export function createConversationWindow(agentId: string, from: BrowserWindow | null): BrowserWindow {
  const window = createWindow(conversationBounds(from))
  conversations.add(window)
  const id = String(window.id)
  window.on('closed', () => {
    conversations.delete(window)
    sendToRenderer('window:closed', id)
  })
  loadPage(window, { conversation: agentId, window: id })
  return window
}

export function focusedWindow(): BrowserWindow | null {
  const window = BrowserWindow.getFocusedWindow()
  return window && (window === main || conversations.has(window)) ? window : null
}

function showForTests(window: BrowserWindow): void {
  window.showInactive()
  if (process.env.ARIES_E2E_VISIBLE) return
  window.setOpacity(0)
  window.setIgnoreMouseEvents(true)
}

export function showMainWindow(): BrowserWindow {
  const window = mainWindow()
  if (!window) return createMainWindow()
  if (window.isMinimized()) window.restore()
  if (process.env.ARIES_E2E) {
    showForTests(window)
    return window
  }
  window.show()
  window.focus()
  return window
}

export function sendToWindow(window: BrowserWindow, channel: string, ...args: unknown[]): void {
  const contents = window.isDestroyed() ? null : window.webContents
  if (!contents || contents.isDestroyed()) return
  if (contents.isLoading()) {
    let queue = pendingSends.get(contents)
    if (!queue) {
      queue = []
      pendingSends.set(contents, queue)
      contents.once('did-finish-load', () => {
        const queued = pendingSends.get(contents)
        pendingSends.delete(contents)
        if (!queued || contents.isDestroyed()) return
        for (const item of queued) contents.send(item.channel, ...item.args)
      })
      contents.once('destroyed', () => pendingSends.delete(contents))
    }
    if (queue.length >= MAX_PENDING_SENDS) queue.shift()
    queue.push({ channel, args })
    return
  }
  contents.send(channel, ...args)
}

export function sendToRenderer(channel: string, ...args: unknown[]): void {
  const window = mainWindow()
  if (window) sendToWindow(window, channel, ...args)
}

export function sendToAll(channel: string, ...args: unknown[]): void {
  sendToRenderer(channel, ...args)
  for (const window of conversations) sendToWindow(window, channel, ...args)
}
