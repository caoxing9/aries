// The island at the notch (macOS): a see-through panel over the top of the
// screen with the notch, which the island's page (`src/renderer/island.html`)
// draws as a black shape grown out of the notch: the agents' state at its
// sides, and with the pointer on it, the conversations that wait, run or
// just ended, each to open or answer. Without a notch, it hangs under the
// menu bar of the main screen. It never takes the keyboard (a non-activating
// panel) and lets the pointer through except where it draws. Turned off
// in Settings › Notch.
//
// What it shows is the app's page's to say (`island:push`, from its agents);
// what is pressed on it goes back to that page (`island:ask`).

import { join } from 'node:path'
import { app, BrowserWindow, type Display, ipcMain, screen } from 'electron'
import type { IslandAsk, IslandPlace, IslandState } from '../shared/island'
import { mainWindow, showMainWindow } from './window'

/** Room for the island at its largest, centred on the notch. */
const WIDTH = 520
const HEIGHT = 420
/** A notch's width in points (14" and 16" MacBook Pros, Airs at their default sizes); `ARIES_NOTCH_WIDTH` for another. */
const NOTCH_WIDTH = Number(process.env.ARIES_NOTCH_WIDTH) || 185

/** `ARIES_ISLAND_DEMO=1`: made-up conversations in place of the app's, to see the island without agents at work. */
const DEMO = !!process.env.ARIES_ISLAND_DEMO
function demoState(): IslandState {
  const now = Date.now()
  return {
    waiting: 1,
    running: 2,
    done: 1,
    bump: 0,
    usage: [
      { id: 'claude', name: 'Claude', left: 40 },
      { id: 'codex', name: 'Codex', left: 85 },
    ],
    zh: (app.getPreferredSystemLanguages()[0] ?? '').startsWith('zh'),
    rows: [
      {
        id: 'demo-1',
        title: 'unthing-mac 移动端',
        stage: 'waiting',
        provider: 'claude',
        detail: 'npm run build && npm test',
        permissionId: 'demo-permission',
        at: now - 95_000,
      },
      {
        id: 'demo-2',
        title: '蔡徐坤背带裤图标与加载动画',
        stage: 'running',
        provider: 'claude',
        detail: '',
        at: now - 168_000,
      },
      {
        id: 'demo-3',
        title: 'Paseo 对 Grok 的支持',
        stage: 'running',
        provider: 'codex',
        detail: '',
        at: now - 569_000,
      },
      { id: 'demo-4', title: 'Kun UI 组件库', stage: 'done', provider: 'claude', detail: '', at: now - 62_000 },
    ],
  }
}

let island: BrowserWindow | null = null
let state: IslandState | null = null
let place: IslandPlace | null = null

/** A display's notch (a built-in screen whose menu bar is the notch's height) and menu bar. */
function placeOf(display: Display): IslandPlace {
  const bar = display.workArea.y - display.bounds.y
  const notch = display.internal && bar >= 30
  // The notch is a point shorter than the work area's top says (32 and 33 on a 14" MacBook Pro, NSScreen's
  // safe area against Electron's): the island no lower than the notch.
  return { notch, notchWidth: notch ? NOTCH_WIDTH : 0, barHeight: bar > 0 ? (notch ? bar - 1 : bar) : 24 }
}

/** The screen with the notch, else the main one. */
function displayOf(): Display {
  return screen.getAllDisplays().find((d) => placeOf(d).notch) ?? screen.getPrimaryDisplay()
}

function send(channel: string, value: unknown): void {
  if (island && !island.isDestroyed()) island.webContents.send(channel, value)
}

/** At the top of the screen with the notch, centred on it. */
function position(): void {
  if (!island || island.isDestroyed()) return
  const display = displayOf()
  place = placeOf(display)
  const { x, y, width } = display.bounds
  island.setBounds({ x: Math.round(x + (width - WIDTH) / 2), y, width: WIDTH, height: HEIGHT })
  send('island:place', place)
}

function createIsland(): void {
  island = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    // A non-activating panel: pressed, it does not bring Aries forward or take the keyboard.
    type: 'panel',
    alwaysOnTop: true,
    enableLargerThanScreen: true,
    webPreferences: {
      preload: join(__dirname, '../preload/island.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })
  // Over the menu bar and full-screen apps, on every desktop.
  island.setAlwaysOnTop(true, 'screen-saver')
  island.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  // The pointer goes through until it is on what the page draws (`island:interactive`).
  island.setIgnoreMouseEvents(true, { forward: true })
  position()

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void island.loadURL(`${process.env.ELECTRON_RENDERER_URL}/island.html`)
  } else {
    void island.loadFile(join(__dirname, '../renderer/island.html'))
  }
  island.once('ready-to-show', () => island?.showInactive())
  island.on('closed', () => {
    island = null
  })
}

export function setUpIsland(): void {
  if (process.platform !== 'darwin' || process.env.ARIES_E2E) return

  ipcMain.on('island:ready', () => {
    if (place) send('island:place', place)
    if (state) send('island:state', state)
  })
  ipcMain.on('island:interactive', (_event, interactive: boolean) => {
    island?.setIgnoreMouseEvents(!interactive, { forward: true })
  })
  ipcMain.on('island:ask', (_event, ask: IslandAsk) => {
    if (DEMO) return void console.info('island ask', ask)
    // Opening a conversation (or a new one) brings Aries forward; an answer is given where it is.
    if (ask.kind === 'open' || ask.kind === 'new') {
      showMainWindow()
      app.focus({ steal: true })
    }
    mainWindow()?.webContents.send('island:ask', ask)
  })
  // From the app's page: what to show.
  if (DEMO) state = demoState()
  ipcMain.on('island:push', (_event, next: IslandState) => {
    if (DEMO) return
    state = next
    send('island:state', next)
  })

  // Made once the page says it is on (Settings › Notch, on by default); the demo always on.
  ipcMain.on('island:enabled', (_event, on: boolean) => setEnabled(on || DEMO))
  app.whenReady().then(() => {
    if (DEMO) setEnabled(true)
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed'] as const) {
      screen.on(event as 'display-added', position)
    }
  })
}

function setEnabled(on: boolean): void {
  if (on && !island) createIsland()
  else if (!on && island && !island.isDestroyed()) island.destroy()
}
