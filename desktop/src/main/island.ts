import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, type Display, ipcMain, Menu, nativeImage, screen, Tray } from 'electron'
import {
  type IslandAsk,
  type IslandPlace,
  type IslandState,
  type MenuBarSide,
  NEW_CONVERSATION,
  OPEN_ARIES,
} from '../shared/island'
import { t, tf } from './i18n'
import { type DecodedAlpha, decodePngAlpha, renderTrayPillPng } from './trayRender'
import { mainWindow, sendToAll, sendToWindow, showMainWindow } from './window'

const WIDTH = 520
const HEIGHT = 420
const NOTCH_WIDTH = Number(process.env.ARIES_NOTCH_WIDTH) || 185
const SAFE_AREAS_DEBOUNCE_MS = 300
const MAX_TRAY_CACHE = 32
const POPOVER_WARM_MS = 1500
const POPOVER_SYNC_FALLBACK_MS = 150

let island: BrowserWindow | null = null
let state: IslandState | null = null
let place: IslandPlace | null = null

let tray: Tray | null = null
let popover: BrowserWindow | null = null
let trayMenu: Menu | null = null
let popoverHiddenAt = 0
let popoverHeight = 120
let popoverPendingShow = false
let popoverSized = false
let popoverStateDirty = false
let popoverWarmTimer: ReturnType<typeof setTimeout> | null = null
let popoverSyncTimer: ReturnType<typeof setTimeout> | null = null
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
let safeAreasInFlight: Promise<void> | null = null
let safeAreasQueued = false
let safeAreasTimer: ReturnType<typeof setTimeout> | null = null

const SAFE_AREAS_SCRIPT = `ObjC.import('AppKit')
const screens = $.NSScreen.screens
const out = []
for (let i = 0; i < screens.count; i++) {
  const s = screens.objectAtIndex(i)
  out.push({ x: s.frame.origin.x, width: s.frame.size.width, height: s.frame.size.height, top: s.safeAreaInsets.top })
}
JSON.stringify(out)`

function readSafeAreas(): Promise<void> {
  if (safeAreasInFlight) {
    safeAreasQueued = true
    return safeAreasInFlight
  }
  safeAreasInFlight = new Promise<void>((resolve) => {
    execFile('osascript', ['-l', 'JavaScript', '-e', SAFE_AREAS_SCRIPT], { timeout: 5000 }, (error, stdout) => {
      if (!error) {
        try {
          const read = JSON.parse(stdout) as SafeArea[]
          if (Array.isArray(read)) safeAreas = read
        } catch {}
      }
      resolve()
    })
  }).finally(() => {
    safeAreasInFlight = null
    if (safeAreasQueued) {
      safeAreasQueued = false
      void readSafeAreas().then(() => {
        position()
        sendNotch()
      })
    }
  })
  return safeAreasInFlight
}

function scheduleSafeAreasRefresh(): void {
  if (safeAreasTimer) clearTimeout(safeAreasTimer)
  safeAreasTimer = setTimeout(() => {
    safeAreasTimer = null
    void readSafeAreas().then(() => {
      position()
      sendNotch()
    })
  }, SAFE_AREAS_DEBOUNCE_MS)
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
  sendToAll('island:notch', hasNotch())
}

function send(channel: string, value: unknown): void {
  if (island && !island.isDestroyed()) island.webContents.send(channel, value)
}

function clearPopoverWarmTimer(): void {
  if (popoverWarmTimer) {
    clearTimeout(popoverWarmTimer)
    popoverWarmTimer = null
  }
}

function clearPopoverSyncTimer(): void {
  if (popoverSyncTimer) {
    clearTimeout(popoverSyncTimer)
    popoverSyncTimer = null
  }
}

function showPopoverNow(): void {
  clearPopoverSyncTimer()
  if (!popover || popover.isDestroyed()) {
    popoverPendingShow = false
    return
  }
  popoverPendingShow = false
  positionPopover(popover)
  popover.show()
  popover.invalidateShadow()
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
  clearPopoverSyncTimer()
  popoverPendingShow = false
  popover?.hide()
  const window = showMainWindow()
  app.focus({ steal: true })
  return window
}

function positionPopover(window: BrowserWindow): void {
  if (!tray || window.isDestroyed()) return
  const at = tray.getBounds()
  const area = screen.getDisplayMatching(at).workArea
  const x = Math.round(
    Math.min(Math.max(at.x + at.width / 2 - POPOVER_WIDTH / 2, area.x + 8), area.x + area.width - POPOVER_WIDTH - 8),
  )
  window.setBounds({ x, y: area.y + 4, width: POPOVER_WIDTH, height: popoverHeight })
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
    const isPopover = popover && event.sender === popover.webContents
    if (state) {
      event.sender.send('island:state', state)
      if (isPopover) popoverStateDirty = false
    }
    const where = isPopover ? POPOVER_PLACE : place
    if (where) event.sender.send('island:place', where)
  })
  ipcMain.on('island:trayImage', () => {})
  ipcMain.on('island:size', (event, height: number) => {
    if (!popover || popover.isDestroyed() || event.sender !== popover.webContents) return
    popoverSized = true
    const nextHeight = Math.ceil(height)
    if (nextHeight > 0) popoverHeight = nextHeight
    if (popoverPendingShow) {
      showPopoverNow()
      return
    }
    if (!popover.isVisible()) return
    const bounds = popover.getBounds()
    if (bounds.height !== popoverHeight) {
      popover.setBounds({ ...bounds, height: popoverHeight })
      popover.invalidateShadow()
    }
  })
  ipcMain.on('island:interactive', (_event, interactive: boolean) => {
    island?.setIgnoreMouseEvents(!interactive, { forward: true })
  })
  ipcMain.on('island:ask', (_event, ask: IslandAsk) => {
    if (ask.kind === 'open' || ask.kind === 'new') openAries()
    mainWindow()?.webContents.send('island:ask', ask)
  })
  ipcMain.on('island:openAries', () => openAries())
  ipcMain.on('island:push', (_event, next: IslandState) => {
    state = next
    send('island:state', next)
    if (popover && !popover.isDestroyed()) {
      if (popover.isVisible() || popoverPendingShow) {
        popover.webContents.send('island:state', next)
        popoverStateDirty = false
      } else {
        popoverStateDirty = true
      }
    }
    trayStatus()
  })

  ipcMain.on('island:enabled', (_event, on: boolean) => setEnabled(on))
  ipcMain.on('island:menuBar', (_event, on: boolean) => setMenuBar(on))
  ipcMain.on('island:menuBarSide', (_event, side: MenuBarSide) => {
    traySide = side === 'right' ? 'right' : 'left'
    trayStatus()
  })
  app.whenReady().then(() => {
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed'] as const) {
      screen.on(event as 'display-added', () => {
        position()
        sendNotch()
        scheduleSafeAreasRefresh()
      })
    }
  })
  app.on('before-quit', () => {
    if (safeAreasTimer) clearTimeout(safeAreasTimer)
    safeAreasTimer = null
    clearPopoverWarmTimer()
    clearPopoverSyncTimer()
  })
}

function setEnabled(on: boolean): void {
  if (on && !island) createIsland()
  else if (!on && island && !island.isDestroyed()) island.destroy()
}

function trayDir(): string {
  return app.isPackaged ? join(process.resourcesPath, 'tray') : join(app.getAppPath(), 'resources', 'tray')
}

let cachedTrayImage: Electron.NativeImage | null = null

function trayImage(): Electron.NativeImage {
  if (!cachedTrayImage) {
    cachedTrayImage = nativeImage.createFromPath(join(trayDir(), 'trayTemplate.png'))
    cachedTrayImage.setTemplateImage(true)
  }
  return cachedTrayImage
}

let cachedMarkAlpha: DecodedAlpha | null | undefined

function markAlpha(): DecodedAlpha | null {
  if (cachedMarkAlpha === undefined) {
    try {
      cachedMarkAlpha = decodePngAlpha(readFileSync(join(trayDir(), 'trayTemplate@2x.png')))
    } catch {
      cachedMarkAlpha = null
    }
  }
  return cachedMarkAlpha
}

const trayBadgeCache = new Map<string, Electron.NativeImage>()

function trayBadge(
  seen: string,
  waiting: number,
  running: number,
  failed: number,
  limited: number,
  done: number,
  side: MenuBarSide,
): Electron.NativeImage {
  const existing = trayBadgeCache.get(seen)
  if (existing) {
    trayBadgeCache.delete(seen)
    trayBadgeCache.set(seen, existing)
    return existing
  }
  const png = renderTrayPillPng({ waiting, running, failed, limited, done, side }, markAlpha())
  const img = nativeImage.createFromBuffer(png, { scaleFactor: 2 })
  trayBadgeCache.set(seen, img)
  while (trayBadgeCache.size > MAX_TRAY_CACHE) {
    const oldest = trayBadgeCache.keys().next().value
    if (oldest === undefined) break
    trayBadgeCache.delete(oldest)
  }
  return img
}

let traySeen = ''
let traySide: MenuBarSide = 'left'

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
  if (!seen) {
    tray.setImage(trayImage())
    return
  }
  tray.setImage(trayBadge(seen, waiting, running, failed, limited, done, traySide))
}

function createPopover(): BrowserWindow {
  const window = new BrowserWindow({
    width: POPOVER_WIDTH,
    height: popoverHeight,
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
    clearPopoverSyncTimer()
    popoverPendingShow = false
    popoverHiddenAt = Date.now()
    window.hide()
  })
  window.on('closed', () => {
    if (popover === window) {
      clearPopoverSyncTimer()
      popover = null
      popoverPendingShow = false
      popoverSized = false
      popoverStateDirty = false
    }
  })
  return window
}

function togglePopover(): void {
  if (!tray) return
  if (popover && !popover.isDestroyed() && popover.isVisible()) {
    clearPopoverSyncTimer()
    popoverPendingShow = false
    popover.hide()
    return
  }
  if (popoverPendingShow) return
  if (Date.now() - popoverHiddenAt < 300) return
  clearPopoverWarmTimer()
  if (!popover || popover.isDestroyed()) {
    popoverPendingShow = true
    popoverSized = false
    popoverStateDirty = false
    popover = createPopover()
    positionPopover(popover)
    return
  }
  if (!popoverSized) {
    popoverPendingShow = true
    if (popoverStateDirty && state) {
      popoverStateDirty = false
      popover.webContents.send('island:state', state)
    }
    positionPopover(popover)
    return
  }
  if (popoverStateDirty && state) {
    popoverStateDirty = false
    popoverPendingShow = true
    popover.webContents.send('island:state', state)
    clearPopoverSyncTimer()
    popoverSyncTimer = setTimeout(() => {
      popoverSyncTimer = null
      if (popoverPendingShow) showPopoverNow()
    }, POPOVER_SYNC_FALLBACK_MS)
    return
  }
  showPopoverNow()
}

function popUpTrayMenu(): void {
  if (!tray) return
  clearPopoverSyncTimer()
  popoverPendingShow = false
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
    trayStatus(true)
    clearPopoverWarmTimer()
    popoverWarmTimer = setTimeout(() => {
      popoverWarmTimer = null
      if (!tray || (popover && !popover.isDestroyed())) return
      popoverSized = false
      popoverStateDirty = false
      popover = createPopover()
    }, POPOVER_WARM_MS)
  } else if (!on && tray) {
    clearPopoverWarmTimer()
    clearPopoverSyncTimer()
    tray.destroy()
    tray = null
    traySeen = ''
    popoverPendingShow = false
    popoverSized = false
    popoverStateDirty = false
    if (popover && !popover.isDestroyed()) popover.destroy()
    popover = null
  }
}
