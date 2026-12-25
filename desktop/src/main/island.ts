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

const WIDTH = 520
const HEIGHT = 420
const NOTCH_WIDTH = Number(process.env.ARIES_NOTCH_WIDTH) || 185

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

let tray: Tray | null = null
let popover: BrowserWindow | null = null
let trayMenu: Menu | null = null
let popoverHiddenAt = 0
const POPOVER_WIDTH = 440
const POPOVER_PLACE: IslandPlace = { notch: false, notchWidth: 0, barHeight: 0, menuBar: true }

const NOTCHED_RATIO = 1.58

interface SafeArea {
  x: number
  width: number
  height: number
  top: number
}

let safeAreas: SafeArea[] | null = null

const SAFE_AREAS_SCRIPT = `ObjC.import('AppKit')
const screens = $.NSScreen.screens
const out = []
for (let i = 0; i < screens.count; i++) {
  const s = screens.objectAtIndex(i)
  out.push({ x: s.frame.origin.x, width: s.frame.size.width, height: s.frame.size.height, top: s.safeAreaInsets.top })
}
JSON.stringify(out)`

function readSafeAreas(): Promise<void> {
  return new Promise((resolve) => {
    execFile('osascript', ['-l', 'JavaScript', '-e', SAFE_AREAS_SCRIPT], { timeout: 5000 }, (error, stdout) => {
      if (!error) {
        try {
          const read = JSON.parse(stdout) as SafeArea[]
          if (Array.isArray(read)) safeAreas = read
        } catch {}
      }
      resolve()
    })
  })
}

let safeAreasRead: Promise<void> | null = null

function placeOf(display: Display): IslandPlace {
  const bar = display.workArea.y - display.bounds.y
  const { x, width, height } = display.bounds
  const said = safeAreas?.find((s) => s.x === x && s.width === width && s.height === height)
  const notch = said ? said.top > 0 : display.internal && bar >= 30 && width / height < NOTCHED_RATIO
  return { notch, notchWidth: notch ? NOTCH_WIDTH : 0, barHeight: bar > 0 ? (notch ? bar - 1 : bar) : 24 }
}

function displayOf(): Display {
  return screen.getAllDisplays().find((d) => placeOf(d).notch) ?? screen.getPrimaryDisplay()
}

function hasNotch(): boolean {
  return screen.getAllDisplays().some((d) => placeOf(d).notch)
}

function sendNotch(): void {
  const notch = hasNotch()
  for (const window of BrowserWindow.getAllWindows()) {
    if (window !== island && window !== popover && !window.isDestroyed()) window.webContents.send('island:notch', notch)
  }
}

function send(channel: string, value: unknown): void {
  if (island && !island.isDestroyed()) island.webContents.send(channel, value)
}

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
    hiddenInMissionControl: true,
    type: 'panel',
    alwaysOnTop: true,
    enableLargerThanScreen: true,
    webPreferences: islandPreferences,
  })
  island.setAlwaysOnTop(true, 'screen-saver')
  island.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  island.setIgnoreMouseEvents(true, { forward: true })
  position()
  loadIslandPage(island)
  island.once('ready-to-show', () => island?.showInactive())
  island.on('closed', () => {
    island = null
  })
}

function openAries(): BrowserWindow {
  popover?.hide()
  const window = showMainWindow()
  app.focus({ steal: true })
  return window
}

export function setUpIsland(): void {
  const here = process.platform === 'darwin' && !process.env.ARIES_E2E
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
    if (popover && event.sender === popover.webContents) trayStatus(true)
  })
  ipcMain.on('island:trayImage', (event, key: number, dataUrl: string) => {
    if (!tray || !popover || event.sender !== popover.webContents || key !== trayKey) return
    const png = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64')
    tray.setImage(nativeImage.createFromBuffer(png, { scaleFactor: 2 }))
  })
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
    if (ask.kind === 'open' || ask.kind === 'new') openAries()
    mainWindow()?.webContents.send('island:ask', ask)
  })
  ipcMain.on('island:openAries', () => openAries())
  if (DEMO) state = demoState()
  ipcMain.on('island:push', (_event, next: IslandState) => {
    if (DEMO) return
    state = next
    sendBoth('island:state', next)
    trayStatus()
  })

  ipcMain.on('island:enabled', (_event, on: boolean) => setEnabled(on || DEMO))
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

function trayImage(): Electron.NativeImage {
  const dir = app.isPackaged ? join(process.resourcesPath, 'tray') : join(app.getAppPath(), 'resources', 'tray')
  const image = nativeImage.createFromPath(join(dir, 'trayTemplate.png'))
  image.setTemplateImage(true)
  return image
}

let markUrl = ''
function markDataUrl(): string {
  if (!markUrl) {
    const dir = app.isPackaged ? join(process.resourcesPath, 'tray') : join(app.getAppPath(), 'resources', 'tray')
    markUrl = nativeImage.createFromPath(join(dir, 'trayTemplate@2x.png')).toDataURL()
  }
  return markUrl
}

let traySeen = ''
let traySide: MenuBarSide = 'left'
let trayKey = 0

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
    type: 'panel',
    alwaysOnTop: true,
    webPreferences: islandPreferences,
  })
  window.setAlwaysOnTop(true, 'pop-up-menu')
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  loadIslandPage(window)
  window.on('blur', () => {
    popoverHiddenAt = Date.now()
    window.hide()
  })
  window.on('closed', () => {
    if (popover === window) popover = null
  })
  return window
}

function togglePopover(): void {
  if (!tray) return
  popover ??= createPopover()
  if (popover.isVisible()) return void popover.hide()
  if (Date.now() - popoverHiddenAt < 300) return
  const at = tray.getBounds()
  const area = screen.getDisplayMatching(at).workArea
  const x = Math.round(
    Math.min(Math.max(at.x + at.width / 2 - POPOVER_WIDTH / 2, area.x + 8), area.x + area.width - POPOVER_WIDTH - 8),
  )
  popover.setBounds({ x, y: area.y + 4, width: POPOVER_WIDTH, height: popover.getBounds().height })
  popover.show()
}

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
    popover ??= createPopover()
  } else if (!on && tray) {
    tray.destroy()
    tray = null
    traySeen = ''
    if (popover && !popover.isDestroyed()) popover.destroy()
    popover = null
  }
}
