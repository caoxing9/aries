// The island at the notch (macOS): a see-through panel over the top of the
// screen with the notch, which the island's page (`src/renderer/island.html`)
// draws as a black shape grown out of the notch: the agents' state at its
// sides, and with the pointer on it, the conversations that wait, run or
// just ended, each to open or answer. Without a notch, it hangs under the
// menu bar of the main screen. It never takes the keyboard (a non-activating
// panel) and lets the pointer through except where it draws. Settings ›
// Notch: on by itself where there is a notch, else only when turned on.
//
// Where there is no notch, Aries's mark in the menu bar (with how many wait
// or run beside it) does the island's work instead: pressed, it drops a
// popover of its own under it, as the menu bar's other marks do (the
// system's popover material, light or dark, a menu's width), drawn by the
// island's page (`menuBar`); with the right button, a menu.
//
// What it shows is the app's page's to say (`island:push`, from its agents);
// what is pressed on it goes back to that page (`island:ask`).

import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { app, BrowserWindow, type Display, ipcMain, Menu, nativeImage, screen, Tray } from 'electron'
import {
  type IslandAsk,
  type IslandPlace,
  type IslandState,
  type MenuBarSide,
  NEW_CONVERSATION,
  OPEN_ARIES,
  type TrayDraw,
} from '../shared/island'
import { t, tf } from './i18n'
import { mainWindow, sendToWindow, showMainWindow } from './window'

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
    failed: 0,
    limited: 0,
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

/** The mark in the menu bar, and the island's page dropped under it. */
let tray: Tray | null = null
let popover: BrowserWindow | null = null
/** The mark's menu, kept while it is open. */
let trayMenu: Menu | null = null
/** When the popover last went away by itself (the press on the mark that took the keyboard from it, not to reopen it). */
let popoverHiddenAt = 0
const POPOVER_WIDTH = 440
/** Where the popover's page draws: as wide as its window. */
const POPOVER_PLACE: IslandPlace = { notch: false, notchWidth: 0, barHeight: 0, menuBar: true }

/**
 * A notched screen is a 16:10 one with the strip beside the notch added above it (1512×982, 1728×1117, 1470×956,
 * 1710×1112 at their default sizes, ≈1.54): squarer than any screen without one (16:10, 1.6; an iMac's 16:9). So a
 * screen with a notch is built in, its menu bar the notch's height and its shape that one; the menu bar's height
 * alone takes some screens without a notch for one.
 */
const NOTCHED_RATIO = 1.58

/** Each screen's frame and the height its notch takes from the top (NSScreen's `safeAreaInsets.top`, 0 without one). */
interface SafeArea {
  x: number
  width: number
  height: number
  top: number
}

/** The screens' safe areas as the system last said them; null until it has (or where it cannot be asked). */
let safeAreas: SafeArea[] | null = null

const SAFE_AREAS_SCRIPT = `ObjC.import('AppKit')
const screens = $.NSScreen.screens
const out = []
for (let i = 0; i < screens.count; i++) {
  const s = screens.objectAtIndex(i)
  out.push({ x: s.frame.origin.x, width: s.frame.size.width, height: s.frame.size.height, top: s.safeAreaInsets.top })
}
JSON.stringify(out)`

/** Asks the system which screens have a notch (Electron does not say); the pages told when it answers. */
function readSafeAreas(): Promise<void> {
  return new Promise((resolve) => {
    execFile('osascript', ['-l', 'JavaScript', '-e', SAFE_AREAS_SCRIPT], { timeout: 5000 }, (error, stdout) => {
      if (!error) {
        try {
          const read = JSON.parse(stdout) as SafeArea[]
          if (Array.isArray(read)) safeAreas = read
        } catch {
          // Unread: the guess from the screen's shape stays.
        }
      }
      resolve()
    })
  })
}

/** The first answer, waited for (once) before a page is told whether there is a notch. */
let safeAreasRead: Promise<void> | null = null

/** A display's notch and menu bar. */
function placeOf(display: Display): IslandPlace {
  const bar = display.workArea.y - display.bounds.y
  const { x, width, height } = display.bounds
  // The system's word where it has given it; else a guess from the screen's shape and its menu bar.
  const said = safeAreas?.find((s) => s.x === x && s.width === width && s.height === height)
  const notch = said ? said.top > 0 : display.internal && bar >= 30 && width / height < NOTCHED_RATIO
  // The notch is a point shorter than the work area's top says (32 and 33 on a 14" MacBook Pro, NSScreen's
  // safe area against Electron's): the island no lower than the notch.
  return { notch, notchWidth: notch ? NOTCH_WIDTH : 0, barHeight: bar > 0 ? (notch ? bar - 1 : bar) : 24 }
}

/** The screen with the notch, else the main one. */
function displayOf(): Display {
  return screen.getAllDisplays().find((d) => placeOf(d).notch) ?? screen.getPrimaryDisplay()
}

/** A screen with a notch among this Mac's (its own, unless its lid is closed). */
function hasNotch(): boolean {
  return screen.getAllDisplays().some((d) => placeOf(d).notch)
}

/** The app's pages, told when a screen with a notch comes or goes (the island's and the mark's defaults follow it). */
function sendNotch(): void {
  const notch = hasNotch()
  for (const window of BrowserWindow.getAllWindows()) {
    if (window !== island && window !== popover && !window.isDestroyed()) window.webContents.send('island:notch', notch)
  }
}

function send(channel: string, value: unknown): void {
  if (island && !island.isDestroyed()) island.webContents.send(channel, value)
}

/** To the island and the popover alike. */
function sendBoth(channel: string, value: unknown): void {
  send(channel, value)
  if (popover && !popover.isDestroyed()) popover.webContents.send(channel, value)
}

function loadIslandPage(window: BrowserWindow): void {
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(`${process.env.ELECTRON_RENDERER_URL}/island.html`)
  } else {
    void window.loadFile(join(__dirname, '../renderer/island.html'))
  }
}

const islandPreferences = {
  preload: join(__dirname, '../preload/island.js'),
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  spellcheck: false,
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
    // Part of the screen's top, not a window to pick: Mission Control leaves it out.
    hiddenInMissionControl: true,
    // A non-activating panel: pressed, it does not bring Aries forward or take the keyboard.
    type: 'panel',
    alwaysOnTop: true,
    enableLargerThanScreen: true,
    webPreferences: islandPreferences,
  })
  // Over the menu bar and full-screen apps, on every desktop.
  island.setAlwaysOnTop(true, 'screen-saver')
  island.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  // The pointer goes through until it is on what the page draws (`island:interactive`).
  island.setIgnoreMouseEvents(true, { forward: true })
  position()
  loadIslandPage(island)
  island.once('ready-to-show', () => island?.showInactive())
  island.on('closed', () => {
    island = null
  })
}

/** Aries's window in front, as it was left (closed, put away or behind others), and the popover gone. */
function openAries(): BrowserWindow {
  popover?.hide()
  const window = showMainWindow()
  app.focus({ steal: true })
  return window
}

export function setUpIsland(): void {
  const here = process.platform === 'darwin' && !process.env.ARIES_E2E
  // Asked by every page, also where there is no island.
  if (here) safeAreasRead = readSafeAreas()
  ipcMain.handle('island:hasNotch', async () => {
    if (!here) return false
    await safeAreasRead
    return hasNotch()
  })
  if (!here) return

  ipcMain.on('island:ready', (event) => {
    const where = popover && event.sender === popover.webContents ? POPOVER_PLACE : place
    if (where) event.sender.send('island:place', where)
    if (state) event.sender.send('island:state', state)
    // The popover's page, (re)loaded: the mark's picture again.
    if (popover && event.sender === popover.webContents) trayStatus(true)
  })
  // The popover's page, the mark's picture drawn.
  ipcMain.on('island:trayImage', (event, key: number, dataUrl: string) => {
    if (!tray || !popover || event.sender !== popover.webContents || key !== trayKey) return
    const png = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64')
    tray.setImage(nativeImage.createFromBuffer(png, { scaleFactor: 2 }))
  })
  // The popover's page, as tall as what it holds.
  ipcMain.on('island:size', (event, height: number) => {
    if (!popover || event.sender !== popover.webContents) return
    const bounds = popover.getBounds()
    popover.setBounds({ ...bounds, height: Math.ceil(height) })
    popover.invalidateShadow()
  })
  ipcMain.on('island:interactive', (_event, interactive: boolean) => {
    island?.setIgnoreMouseEvents(!interactive, { forward: true })
  })
  ipcMain.on('island:ask', (_event, ask: IslandAsk) => {
    if (DEMO) return void console.info('island ask', ask)
    // Opening a conversation (or a new one) brings Aries forward; an answer is given where it is.
    if (ask.kind === 'open' || ask.kind === 'new') openAries()
    mainWindow()?.webContents.send('island:ask', ask)
  })
  ipcMain.on('island:openAries', () => openAries())
  // From the app's page: what to show.
  if (DEMO) state = demoState()
  ipcMain.on('island:push', (_event, next: IslandState) => {
    if (DEMO) return
    state = next
    sendBoth('island:state', next)
    trayStatus()
  })

  // Made once the page says it is on (Settings › Notch: on where there is a notch, unless turned off); the demo always on.
  ipcMain.on('island:enabled', (_event, on: boolean) => setEnabled(on || DEMO))
  // The mark in the menu bar (Settings › Notch: on where there is no notch, unless turned off).
  ipcMain.on('island:menuBar', (_event, on: boolean) => setMenuBar(on))
  ipcMain.on('island:menuBarSide', (_event, side: MenuBarSide) => {
    traySide = side === 'right' ? 'right' : 'left'
    trayStatus()
  })
  app.whenReady().then(() => {
    if (DEMO) setEnabled(true)
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed'] as const) {
      screen.on(event as 'display-added', () => {
        position()
        sendNotch()
        // Asked again (a screen came, went or changed size), and said again once answered.
        void readSafeAreas().then(() => {
          position()
          sendNotch()
        })
      })
    }
  })
}

function setEnabled(on: boolean): void {
  if (on && !island) createIsland()
  else if (!on && island && !island.isDestroyed()) island.destroy()
}

/** Aries's mark as a template image (the menu bar's colour): `resources/tray` here, `Contents/Resources/tray` packaged. */
function trayImage(): Electron.NativeImage {
  const dir = app.isPackaged ? join(process.resourcesPath, 'tray') : join(app.getAppPath(), 'resources', 'tray')
  // Its @2x beside it is found by its name.
  const image = nativeImage.createFromPath(join(dir, 'trayTemplate.png'))
  image.setTemplateImage(true)
  return image
}

/** The mark's template picture at twice its size, for the popover's page to draw with (`TrayDraw.mark`). */
let markUrl = ''
function markDataUrl(): string {
  if (!markUrl) {
    const dir = app.isPackaged ? join(process.resourcesPath, 'tray') : join(app.getAppPath(), 'resources', 'tray')
    markUrl = nativeImage.createFromPath(join(dir, 'trayTemplate@2x.png')).toDataURL()
  }
  return markUrl
}

/** The last picture asked for (what it shows, and its number), so the same is not drawn twice and a late one is let go. */
let traySeen = ''
/** Which side of the mark its counts go. */
let traySide: MenuBarSide = 'left'
let trayKey = 0

/**
 * Beside the mark, each kind that has any, in the island's colours: a hand and how many wait, the spark and how many
 * run, a red warning and how many failed, a clock and how many wait for the usage limit to lift, a tick and how many
 * just ended unread; the plain template mark while none
 * does. The popover's page draws it (`island/trayImage.ts`, `island:trayImage` back). The tooltip says it in words.
 */
function trayStatus(force = false): void {
  if (!tray) return
  const { waiting = 0, running = 0, failed = 0, limited = 0, done = 0, zh = false } = state ?? {}
  const words = zh
    ? [
        waiting && `等待 ${waiting}`,
        running && `运行中 ${running}`,
        failed && `失败 ${failed}`,
        limited && `用量限制 ${limited}`,
        done && `已完成 ${done}`,
      ]
    : [
        waiting && `${waiting} waiting`,
        running && `${running} running`,
        failed && `${failed} failed`,
        limited && `${limited} at usage limit`,
        done && `${done} done`,
      ]
  const said = words.filter(Boolean).join(' · ')
  tray.setToolTip(said ? `Aries — ${said}` : 'Aries')

  const seen = said ? `${waiting},${running},${failed},${limited},${done},${traySide}` : ''
  if (seen === traySeen && !force) return
  traySeen = seen
  trayKey += 1
  if (!seen) return void tray.setImage(trayImage())
  popover ??= createPopover()
  const ask: TrayDraw = { waiting, running, failed, limited, done, mark: markDataUrl(), side: traySide, key: trayKey }
  popover.webContents.send('island:trayDraw', ask)
}

function createPopover(): BrowserWindow {
  const window = new BrowserWindow({
    width: POPOVER_WIDTH,
    height: 120,
    show: false,
    frame: false,
    // A see-through window: the page draws the island's black, its corners rounded, the shadow following it.
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: true,
    roundedCorners: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    // A non-activating panel: it takes the keyboard (so a press elsewhere takes it away) without bringing Aries forward.
    type: 'panel',
    alwaysOnTop: true,
    webPreferences: islandPreferences,
  })
  window.setAlwaysOnTop(true, 'pop-up-menu')
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  loadIslandPage(window)
  // A press anywhere else puts it away, as a menu's.
  window.on('blur', () => {
    popoverHiddenAt = Date.now()
    window.hide()
  })
  window.on('closed', () => {
    if (popover === window) popover = null
  })
  return window
}

/** Pressed: the popover under the mark, or away again. */
function togglePopover(): void {
  if (!tray) return
  popover ??= createPopover()
  if (popover.isVisible()) return void popover.hide()
  // The press on the mark that just took the keyboard from it (and so put it away) is not one to open it again.
  if (Date.now() - popoverHiddenAt < 300) return
  const at = tray.getBounds()
  const area = screen.getDisplayMatching(at).workArea
  const x = Math.round(
    Math.min(Math.max(at.x + at.width / 2 - POPOVER_WIDTH / 2, area.x + 8), area.x + area.width - POPOVER_WIDTH - 8),
  )
  popover.setBounds({ x, y: area.y + 4, width: POPOVER_WIDTH, height: popover.getBounds().height })
  popover.show()
}

/** Pressed with the right button: its menu. */
function popUpTrayMenu(): void {
  if (!tray) return
  popover?.hide()
  const zh = state?.zh ? 1 : 0
  trayMenu = Menu.buildFromTemplate([
    { label: OPEN_ARIES[zh], click: () => openAries() },
    { label: NEW_CONVERSATION[zh], click: () => sendToWindow(openAries(), 'menu', 'conversation.new') },
    { type: 'separator' },
    { label: t('Settings…'), click: () => sendToWindow(openAries(), 'menu', 'settings.open') },
    { type: 'separator' },
    // Not asked twice as ⌘Q is: not a key pressed by mistake.
    { label: tf('Quit {}', app.name), click: () => app.quit() },
  ])
  tray.popUpContextMenu(trayMenu)
}

function setMenuBar(on: boolean): void {
  if (on && !tray) {
    tray = new Tray(trayImage())
    tray.setToolTip('Aries')
    tray.on('click', togglePopover)
    tray.on('right-click', popUpTrayMenu)
    trayStatus()
    // Made now, so it is drawn by the time it is first pressed.
    popover ??= createPopover()
  } else if (!on && tray) {
    tray.destroy()
    tray = null
    traySeen = ''
    if (popover && !popover.isDestroyed()) popover.destroy()
    popover = null
  }
}
