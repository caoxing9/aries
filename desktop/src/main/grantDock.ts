// The drag-to-allow card: while System Settings shows a privacy list Aries
// is waiting to be in (Accessibility, Screen Recording), a small card floats
// under that list with Aries as a tile to drag up into it, as the Mac apps
// of the day do it. It follows the window, has a dot per grant when more
// than one is missing and goes on to the next by itself, and leaves once
// they are there or when it is closed.

import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { app, BrowserWindow, ipcMain, type NativeImage, nativeImage, screen } from 'electron'

import { tf, t } from './i18n'

const CARD_WIDTH = 320
const CARD_HEIGHT = 100
/** How far the tile stands out over the card's top edge. */
const OVERHANG = 24
/** Clear room in the window around the two, for their shadows; it is also their distance from System Settings. */
const TOP = 16
const MARGIN = 20
const WIDTH = CARD_WIDTH + MARGIN * 2
const HEIGHT = TOP + OVERHANG + CARD_HEIGHT + MARGIN
/** System Settings' sidebar: the card is centred under the list, not under the window. */
const SIDEBAR = 232

/** System Settings' front window, in screen points from the top left (as Electron's), or null. */
const FRAME_SCRIPT = `
ObjC.import('AppKit'); ObjC.import('CoreGraphics')
function run() {
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.apple.systempreferences')
  if (apps.count === 0) return 'null'
  const pid = apps.objectAtIndex(0).processIdentifier
  const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || []
  for (const w of list) {
    if (w.kCGWindowOwnerPID !== pid || w.kCGWindowLayer !== 0) continue
    const b = w.kCGWindowBounds
    if (b.Width > 300 && b.Height > 300) return JSON.stringify({ x: b.X, y: b.Y, width: b.Width, height: b.Height })
  }
  return 'null'
}`

interface Frame {
  x: number
  y: number
  width: number
  height: number
}

function settingsFrame(): Promise<Frame | null> {
  return new Promise((resolve) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', FRAME_SCRIPT], { timeout: 2000 }, (error, out) => {
      if (error) return resolve(null)
      try {
        resolve(JSON.parse(out.trim()) as Frame | null)
      } catch {
        resolve(null)
      }
    })
  })
}

type Side = 'below' | 'right' | 'left' | 'inside'

/**
 * Where the card's window goes: under System Settings' list, where it hides
 * none of it; beside the window where there is no room below; over the
 * list's bottom only when the window fills the screen.
 */
export function placeDock(frame: Frame, area: Frame): { side: Side; bounds: Frame } {
  const size = { width: WIDTH, height: HEIGHT }
  const bottom = frame.y + frame.height
  const right = frame.x + frame.width
  const listMiddle = frame.x + (frame.width + SIDEBAR) / 2
  const x = Math.max(area.x, Math.min(listMiddle - WIDTH / 2, area.x + area.width - WIDTH))
  if (bottom + HEIGHT <= area.y + area.height) return { side: 'below', bounds: { x, y: bottom, ...size } }
  const y = Math.max(area.y, Math.min(bottom, area.y + area.height) - HEIGHT)
  if (right + WIDTH <= area.x + area.width) return { side: 'right', bounds: { x: right, y, ...size } }
  if (frame.x - WIDTH >= area.x) return { side: 'left', bounds: { x: frame.x - WIDTH, y, ...size } }
  return { side: 'inside', bounds: { x, y, ...size } }
}

/** Aries.app, which the privacy lists take; in development, the Electron app running it. */
function bundlePath(): string {
  return join(dirname(app.getPath('exe')), '..', '..')
}

let dock: BrowserWindow | null = null
let timer: NodeJS.Timeout | null = null
let icon: NativeImage | null = null
let generation = 0

ipcMain.on('grant-dock:drag', (event) => {
  if (!dock || dock.isDestroyed() || event.sender !== dock.webContents || !icon) return
  event.sender.startDrag({ file: bundlePath(), icon: icon.resize({ width: 48, height: 48 }) })
})

ipcMain.on('grant-dock:close', (event) => {
  if (dock && !dock.isDestroyed() && event.sender === dock.webContents) stopGrantDock()
})

/** One grant to wait for. */
export interface GrantStep {
  /** The list's name, as in "Aries can now use Accessibility". */
  what: string
  /** What it is for, under the card's line. */
  hint: string
  granted: () => boolean
  /** Brings System Settings to its list. */
  open: () => Promise<void>
}

/** What the card shows, sent whole on each change. */
interface CardState {
  line: string
  hint: string
  step: number
  done: boolean
  leaving: boolean
}

function page(name: string, steps: number, iconUrl: string): string {
  const dots = steps > 1 ? `<div class="dots">${'<i></i>'.repeat(steps)}</div>` : ''
  return `<!doctype html><html><head><meta charset="utf-8"><style>
:root { color-scheme: light dark; }
* { box-sizing: border-box; margin: 0; }
html, body { height: 100%; background: transparent; overflow: hidden; cursor: default; user-select: none; -webkit-user-select: none;
  font: 12px/16px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif; color: light-dark(rgba(0,0,0,.6), rgba(255,255,255,.62)); }
#dock { position: absolute; left: ${MARGIN}px; top: ${TOP + OVERHANG}px; width: ${CARD_WIDTH}px; height: ${CARD_HEIGHT}px;
  animation: rise .42s cubic-bezier(.2,.9,.3,1.15) both; }
@keyframes rise { from { opacity: 0; transform: translateY(12px) scale(.97); } }
.card { position: absolute; inset: 0; border-radius: 22px; padding: 35px 16px 0; text-align: center;
  background: light-dark(rgba(233,233,235,.97), rgba(44,44,47,.97));
  box-shadow: 0 0 0 .5px light-dark(rgba(0,0,0,.2), rgba(0,0,0,.6)), inset 0 0 0 .5px light-dark(rgba(255,255,255,.7), rgba(255,255,255,.16)), 0 5px 14px rgba(0,0,0,.2); }
.line { font-size: 13.5px; line-height: 18px; font-weight: 600; color: light-dark(#1d1d1f, #fff); }
.line, .hint { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hint { margin-top: 2px; }
.dots { position: absolute; left: 0; right: 0; bottom: 9px; display: flex; justify-content: center; gap: 6px; }
.dots i { width: 6px; height: 6px; border-radius: 50%; background: currentColor; opacity: .35; transition: opacity .25s; }
.dots i.on { opacity: 1; }
.single .card { padding-top: 41px; }
.close { position: absolute; right: 9px; top: 9px; width: 20px; height: 20px; padding: 0; border: 0; border-radius: 50%; display: grid; place-items: center;
  color: inherit; background: light-dark(rgba(0,0,0,.1), rgba(255,255,255,.14)); }
.close:hover { background: light-dark(rgba(0,0,0,.18), rgba(255,255,255,.24)); }
.tile { position: absolute; left: 50%; top: -${OVERHANG}px; width: 240px; height: 47px; margin-left: -120px; border-radius: 14px;
  display: flex; align-items: center; padding: 0 12px; cursor: grab; color: light-dark(#1d1d1f, #fff);
  background: light-dark(#fff, #48484b); box-shadow: 0 0 0 .5px light-dark(rgba(0,0,0,.18), rgba(0,0,0,.6)), 0 2px 7px rgba(0,0,0,.16);
  transition: box-shadow .2s; animation: beckon 3.2s ease-in-out 1s infinite; }
@keyframes beckon { 0%, 36%, 100% { transform: none; } 12% { transform: translateY(-6px); } 22% { transform: none; } 29% { transform: translateY(-3px); } }
.tile:hover { animation: none; box-shadow: 0 0 0 .5px light-dark(rgba(0,0,0,.18), rgba(0,0,0,.6)), 0 5px 14px rgba(0,0,0,.26); }
.tile:active { cursor: grabbing; }
.tile img { width: 30px; height: 30px; flex: none; }
.tile b { flex: 1; min-width: 0; text-align: center; font-size: 13.5px; font-weight: 600; }
.end { width: 30px; flex: none; display: grid; place-items: center end; } .end svg { grid-area: 1 / 1; }
.grip { opacity: .38; }
.check { color: light-dark(#28a745, #30d158); visibility: hidden; }
.done .tile { animation: none; cursor: default; }
.done .grip { visibility: hidden; } .done .check { visibility: visible; animation: pop .35s cubic-bezier(.2,.9,.3,1.4) both; }
@keyframes pop { from { opacity: 0; transform: scale(.6); } }
#dock.leaving { animation: fall .3s ease-in both; } @keyframes fall { to { opacity: 0; transform: translateY(12px) scale(.98); } }
@media (prefers-reduced-motion: reduce) { #dock, #dock.leaving, .tile, .done .check { animation: none; } #dock.leaving { opacity: 0; } }
</style></head><body><div id="dock"${steps > 1 ? '' : ' class="single"'}>
<div class="card"><div class="line" id="line"></div><div class="hint" id="hint"></div>${dots}
<button class="close" id="close" aria-label="${t('Close')}"><svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M1 1l6 6M7 1L1 7"/></svg></button></div>
<div class="tile" id="tile" draggable="true"><img src="${iconUrl}" alt="" draggable="false"><b>${name}</b><span class="end">
<svg class="grip" width="10" height="16" viewBox="0 0 10 16" fill="currentColor"><circle cx="2" cy="2" r="1.5"/><circle cx="8" cy="2" r="1.5"/><circle cx="2" cy="8" r="1.5"/><circle cx="8" cy="8" r="1.5"/><circle cx="2" cy="14" r="1.5"/><circle cx="8" cy="14" r="1.5"/></svg>
<svg class="check" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></span></div>
</div>
<script>
const { ipcRenderer } = require('electron')
const at = (id) => document.getElementById(id)
at('tile').addEventListener('dragstart', (e) => { e.preventDefault(); ipcRenderer.send('grant-dock:drag') })
at('close').addEventListener('click', () => ipcRenderer.send('grant-dock:close'))
ipcRenderer.on('grant-dock:state', (_e, s) => {
  at('line').textContent = s.line; at('hint').textContent = s.hint
  at('dock').classList.toggle('done', s.done); at('dock').classList.toggle('leaving', s.leaving)
  document.querySelectorAll('.dots i').forEach((dot, i) => dot.classList.toggle('on', i === s.step))
})
</script></body></html>`
}

export function stopGrantDock(): void {
  generation += 1
  if (timer) clearInterval(timer)
  timer = null
  const current = dock
  dock = null
  if (current && !current.isDestroyed()) current.destroy()
}

/**
 * Shows the card at System Settings, already at the first step's list, and
 * waits for each step's grant in turn, which it checks itself: `onGranted`
 * is called for each, and the next one's list opened. Another call replaces
 * the one before.
 */
export async function showGrantDock(steps: GrantStep[], onGranted: () => void): Promise<void> {
  if (process.platform !== 'darwin' || steps.length === 0) return
  stopGrantDock()
  const gen = generation
  // Not app.getFileIcon: on an app bundle it takes Electron down (45.5, macOS 27).
  const loadedIcon = await nativeImage
    .createThumbnailFromPath(bundlePath(), { width: 96, height: 96 })
    .catch(() => null)
  if (gen !== generation) return
  icon = loadedIcon
  const name = app.getName() === 'Electron' ? 'Electron' : 'Aries'
  const window = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    show: false,
    frame: false,
    // The tile stands out over the card, so the page draws both and their
    // shadows: a vibrancy or a window shadow would be of the whole rectangle.
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    // Doesn't take System Settings' place in front; the first click drags.
    type: 'panel',
    acceptFirstMouse: true,
    alwaysOnTop: true,
    // Our own page, no remote content: a short script asks the main process to start the drag.
    webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false },
  })
  dock = window
  window.on('closed', () => {
    if (dock === window) stopGrantDock()
  })
  window.setAlwaysOnTop(true, 'floating')
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })

  let step = 0
  let side: Side = 'below'
  let done = false
  let leaving = false
  const gone = (): boolean => dock !== window || window.isDestroyed()
  const update = (): void => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return
    const { what, hint } = steps[step]
    const state: CardState = {
      line: done
        ? tf('{} can now use {}', name, what)
        : side === 'left' || side === 'right'
          ? t('Drag this into the list')
          : t('Drag this into the list above'),
      hint,
      step,
      done,
      leaving,
    }
    window.webContents.send('grant-dock:state', state)
  }
  // The page hears its state once it has loaded.
  window.webContents.on('did-finish-load', update)
  void window.loadURL(
    `data:text/html;charset=utf-8,${encodeURIComponent(page(name, steps.length, icon?.toDataURL() ?? ''))}`,
  )

  let seen = false
  let missing = 0
  let inFlight = false
  let started = Date.now()
  /** The check shows a moment; then the next grant still missing, or the card leaves. */
  const advance = async (): Promise<void> => {
    if (gone()) return
    const next = steps.findIndex((s, i) => i > step && !s.granted())
    if (next < 0) {
      leaving = true
      update()
      setTimeout(() => dock === window && stopGrantDock(), 320)
      return
    }
    await steps[next].open().catch(() => {})
    if (gone()) return
    step = next
    done = false
    started = Date.now()
    update()
  }
  const tick = async (): Promise<void> => {
    if (inFlight || done || gone()) return
    inFlight = true
    try {
      if (steps[step].granted()) {
        done = true
        onGranted()
        update()
        setTimeout(() => void advance(), 1100)
        return
      }
      // Ten minutes at most; and gone with System Settings.
      if (Date.now() - started > 10 * 60_000) return stopGrantDock()
      const frame = await settingsFrame()
      if (done || gone()) return
      if (!frame) {
        if (seen && ++missing > 4) return stopGrantDock()
        window.hide()
        return
      }
      seen = true
      missing = 0
      const placed = placeDock(frame, screen.getDisplayMatching(frame).workArea)
      const bounds = {
        x: Math.round(placed.bounds.x),
        y: Math.round(placed.bounds.y),
        width: placed.bounds.width,
        height: placed.bounds.height,
      }
      if (placed.side !== side) {
        side = placed.side
        update()
      }
      const now = window.getBounds()
      if (now.x !== bounds.x || now.y !== bounds.y || now.width !== bounds.width || now.height !== bounds.height)
        window.setBounds(bounds)
      if (!window.isVisible()) window.showInactive()
    } finally {
      inFlight = false
    }
  }
  timer = setInterval(() => void tick(), 400)
  void tick()
}
