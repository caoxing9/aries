// The app's one window: translucent on macOS (the sidebar shows the
// system's sidebar material through a transparent page), the traffic
// lights inset into the sidebar's header, and where it was left last time.

import { join } from 'node:path'
import { app, autoUpdater, BrowserWindow, nativeTheme, type Rectangle, screen, shell } from 'electron'
import type { WindowState } from '../shared/bridge'
import { readPrefs, type WindowBounds, writePrefs } from './prefs'

const mac = process.platform === 'darwin'

/**
 * The traffic lights' top-left corner: centred on the 40px title bar row the
 * renderer draws (`h-10`).
 */
export const TRAFFIC_LIGHTS = { x: 10, y: 14 }

/** How much the page is scaled (the text size setting, `zoom` on its root): the title bar row is `40 × zoom` points high. */
let pageZoom = 1

/** The traffic lights at `zoom`: still centred on the title bar row, which the page scales and they do not. */
export function trafficLightsAt(zoom: number): { x: number; y: number } {
  return { x: TRAFFIC_LIGHTS.x, y: Math.round(TRAFFIC_LIGHTS.y + 20 * (zoom - 1)) }
}

/** The page's zoom (the text size): set on the page, and the traffic lights move to stay on its title bar row. */
export function setPageZoom(window: BrowserWindow, zoom: number): void {
  if (!Number.isFinite(zoom) || zoom < 0.5 || zoom > 2) return
  pageZoom = zoom
  if (!window.isDestroyed()) window.webContents.setZoomFactor(zoom)
  if (mac && !window.isDestroyed()) window.setWindowButtonPosition(trafficLightsAt(zoom))
}

const DEFAULT_SIZE = { width: 1280, height: 820 }
const MIN_SIZE = { width: 760, height: 520 }

let main: BrowserWindow | null = null

/** The app is quitting (or restarting into an update): windows close for good. */
let quitting = false
app.on('before-quit', () => {
  quitting = true
})
autoUpdater.on('before-quit-for-update', () => {
  quitting = true
})

export function mainWindow(): BrowserWindow | null {
  return main && !main.isDestroyed() ? main : null
}

export function windowState(window: BrowserWindow): WindowState {
  return { fullScreen: window.isFullScreen(), focused: window.isFocused() }
}

/** Last time's bounds, when they are still on a screen; else the default size, centred. */
function restoredBounds(): WindowBounds {
  const saved = readPrefs().window
  if (!saved || saved.width < MIN_SIZE.width || saved.height < MIN_SIZE.height) return DEFAULT_SIZE
  if (saved.x === undefined || saved.y === undefined) return { ...DEFAULT_SIZE, ...saved, x: undefined, y: undefined }
  const rect: Rectangle = { x: saved.x, y: saved.y, width: saved.width, height: saved.height }
  // A display that was unplugged since: at least a corner of the title bar must be on one.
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
  // Full screen and zoomed, the normal bounds are what to come back to.
  const { x, y, width, height } = fullScreen || maximized ? window.getNormalBounds() : window.getBounds()
  writePrefs({ window: { x, y, width, height, maximized, fullScreen } })
}

export function createMainWindow(): BrowserWindow {
  const bounds = restoredBounds()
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
          // The page is transparent where the sidebar is: the material
          // shows through, and the rest paints its own background.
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
      // The browser beside the conversation, and previews of pages and PDFs.
      webviewTag: true,
      // Chromium's PDF viewer, for a PDF's preview.
      plugins: true,
    },
  })
  main = window

  window.once('ready-to-show', () => {
    if (bounds.maximized) window.maximize()
    // Under the e2e harness the window shows without taking the keyboard:
    // what the person at the Mac types meanwhile goes on going to their own
    // window, not into a test's (the tests type through the page).
    if (process.env.ARIES_E2E) showForTests(window)
    else window.show()
    if (bounds.fullScreen) window.setFullScreen(true)
  })

  // The chrome follows full screen (no traffic lights) and focus.
  const sendState = () => {
    if (!window.isDestroyed()) window.webContents.send('window:state', windowState(window))
  }
  for (const event of ['enter-full-screen', 'leave-full-screen', 'focus', 'blur'] as const) {
    window.on(event as 'focus', sendState)
  }

  // Where it is, kept as it moves (after it settles) and when it closes.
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
    // On macOS a closed window is only put away: its page goes on
    // watching the agents, so a turn that ends or an agent that asks
    // still says so on this Mac (as it does on the phone), and the Dock
    // brings the window back as it was. Quitting closes it for good.
    if (process.platform !== 'darwin' || quitting || process.env.ARIES_E2E) return
    event.preventDefault()
    if (window.isFullScreen()) {
      window.once('leave-full-screen', () => window.hide())
      window.setFullScreen(false)
    } else window.hide()
  })
  window.on('closed', () => {
    if (main === window) main = null
  })

  // Links open in the browser, never in the app's window.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  // The browser beside the conversation (`<webview>`): a page of the web, no
  // preload, no Node; a link it opens in a new window loads in its place.
  window.webContents.on('will-attach-webview', (_event, prefs, params) => {
    delete prefs.preload
    prefs.nodeIntegration = false
    prefs.contextIsolation = true
    prefs.sandbox = true
    if (!/^(https?|aries-file|about|data):/.test(params.src)) params.src = 'about:blank'
  })
  window.webContents.on('did-attach-webview', (_event, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/.test(url)) void contents.loadURL(url)
      return { action: 'deny' }
    })
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== window.webContents.getURL()) {
      event.preventDefault()
      if (/^https?:/.test(url)) void shell.openExternal(url)
    }
  })

  // The Browser page's guest: sandboxed, no preload, no Node, web pages
  // only; a page's new windows open in the default browser.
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
    guest.setWindowOpenHandler(({ url }) => {
      if (/^https?:/.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    guest.on('will-navigate', (event, url) => {
      if (!/^(https?:|about:blank)/i.test(url)) event.preventDefault()
    })
  })

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'))
  }
  return window
}

/** The window in front, made again if it was closed. */
/**
 * A test's window, out of the way of the person at the Mac: shown (so it
 * paints and its screenshots are real) without taking the keyboard, but
 * see-through and letting the pointer through, so it is neither seen nor
 * clicked into by accident (the tests drive the page itself, not the
 * screen). `ARIES_E2E_VISIBLE=1` shows it, to watch a test.
 */
function showForTests(window: BrowserWindow): void {
  window.showInactive()
  if (process.env.ARIES_E2E_VISIBLE) return
  window.setOpacity(0)
  window.setIgnoreMouseEvents(true)
}

export function showMainWindow(): BrowserWindow {
  const window = mainWindow()
  // A new one shows itself once it has something to show.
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

/** Something for the renderer, once it has loaded (a window made for it may still be loading). */
export function sendToRenderer(channel: string, ...args: unknown[]): void {
  const window = mainWindow()
  if (!window) return
  const contents = window.webContents
  if (contents.isLoading()) contents.once('did-finish-load', () => contents.send(channel, ...args))
  else contents.send(channel, ...args)
}
