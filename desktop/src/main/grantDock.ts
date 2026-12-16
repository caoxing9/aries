// The drag-to-allow bar: while System Settings shows a privacy list Aries
// is waiting to be in (Accessibility, Screen Recording), a small floating
// bar sits on the bottom of its window with Aries's icon to drag up into
// the list, as the Mac apps of the day do it. It follows the window, shows
// a looping hint of the drag, and says so and goes once the grant is there.

import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { app, BrowserWindow, ipcMain, type NativeImage, nativeImage, nativeTheme, screen } from 'electron'

import { tf, t } from './i18n'

const HEIGHT = 124
const INSET = 10
/** Beside the window: narrower, the line on two rows. */
const SIDE_WIDTH = 340
const SIDE_HEIGHT = 150
const GAP = 8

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
 * Where the bar goes: under System Settings' window, where it hides none
 * of the list; beside it where there is no room below; inside the
 * window's bottom only when the window fills the screen.
 */
export function placeDock(frame: Frame, area: Frame): { side: Side; bounds: Frame } {
  const below = frame.y + frame.height + GAP
  if (below + HEIGHT <= area.y + area.height)
    return { side: 'below', bounds: { x: frame.x + INSET, y: below, width: frame.width - INSET * 2, height: HEIGHT } }
  const y = Math.max(area.y, Math.min(frame.y + frame.height - SIDE_HEIGHT - INSET, area.y + area.height - SIDE_HEIGHT))
  const right = frame.x + frame.width + GAP
  if (right + SIDE_WIDTH <= area.x + area.width)
    return { side: 'right', bounds: { x: right, y, width: SIDE_WIDTH, height: SIDE_HEIGHT } }
  const left = frame.x - GAP - SIDE_WIDTH
  if (left >= area.x) return { side: 'left', bounds: { x: left, y, width: SIDE_WIDTH, height: SIDE_HEIGHT } }
  return {
    side: 'inside',
    bounds: {
      x: frame.x + INSET,
      y: frame.y + frame.height - HEIGHT - INSET,
      width: frame.width - INSET * 2,
      height: HEIGHT,
    },
  }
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

function page(name: string, what: string, iconUrl: string): string {
  const dark = nativeTheme.shouldUseDarkColors
  const line = tf('Drag {} to the list above to allow {}', name, what)
    .replace(name, `<b>${name}</b>`)
    .replace(what, `<b>${what}</b>`)
  return `<!doctype html><html><head><meta charset="utf-8"><style>
:root { color-scheme: ${dark ? 'dark' : 'light'}; }
* { box-sizing: border-box; margin: 0; }
html, body { height: 100%; background: transparent; overflow: hidden; user-select: none; -webkit-user-select: none;
  font: 13px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif; color: ${dark ? 'rgba(255,255,255,.62)' : 'rgba(0,0,0,.55)'}; }
b { font-weight: 600; color: ${dark ? '#fff' : '#000'}; }
.card { position: absolute; inset: 0; border-radius: 18px; padding: 14px 16px; display: flex; flex-direction: column; gap: 12px;
  background: ${dark ? 'rgba(40,40,44,.55)' : 'rgba(255,255,255,.55)'};
  animation: rise .42s cubic-bezier(.2,.9,.3,1.25) both; }
@keyframes rise { from { opacity: 0; transform: translateY(18px) scale(.97); } }
.top { display: flex; align-items: center; gap: 10px; min-height: 28px; line-height: 1.35; }
.point { display: flex; flex: none; } .right .point { transform: rotate(-90deg); } .left .point { transform: rotate(90deg); }
.arrow { width: 22px; height: 22px; color: #0a84ff; animation: nudge 1.4s ease-in-out infinite; }
@keyframes nudge { 50% { transform: translateY(-4px); } }
.row { position: relative; height: 52px; border-radius: 12px; display: flex; align-items: center; gap: 10px; padding: 0 12px;
  background: ${dark ? 'rgba(255,255,255,.08)' : 'rgba(255,255,255,.9)'};
  border: 1px solid ${dark ? 'rgba(255,255,255,.1)' : 'rgba(0,0,0,.08)'}; cursor: grab; color: ${dark ? '#fff' : '#000'}; font-size: 14px;
  transition: transform .2s, box-shadow .2s; }
.row:hover { transform: translateY(-1px); box-shadow: 0 6px 18px rgba(0,0,0,.18); }
.row:active { cursor: grabbing; }
.row img { width: 32px; height: 32px; }
.row .grip { margin-left: auto; display: flex; align-items: center; gap: 6px; font-size: 12px; color: ${dark ? 'rgba(255,255,255,.45)' : 'rgba(0,0,0,.4)'}; }
.ghost { position: absolute; left: 12px; top: 10px; width: 32px; height: 32px; pointer-events: none; opacity: 0;
  animation: lift 2.8s cubic-bezier(.4,0,.2,1) .8s infinite; }
@keyframes lift {
  0% { opacity: 0; transform: translate(0, 0) scale(1); }
  12% { opacity: .95; transform: translate(0, -4px) scale(1.12); }
  70% { opacity: .9; transform: translate(120px, -88px) scale(1.12); }
  85%, 100% { opacity: 0; transform: translate(130px, -96px) scale(.8); } }
.hand { position: absolute; left: 30px; top: 26px; width: 18px; height: 18px; opacity: 0; pointer-events: none;
  animation: hand 2.8s cubic-bezier(.4,0,.2,1) .8s infinite; }
@keyframes hand {
  0% { opacity: 0; transform: translate(0, 0); }
  12% { opacity: 1; transform: translate(0, -4px); }
  70% { opacity: 1; transform: translate(120px, -88px); }
  85%, 100% { opacity: 0; transform: translate(130px, -96px); } }
.done .ghost, .done .hand { display: none; }
.check { display: none; margin-left: auto; color: #30d158; font-weight: 600; font-size: 13px; align-items: center; gap: 6px; }
.done .grip { display: none; } .done .check { display: flex; animation: pop .35s cubic-bezier(.2,.9,.3,1.4) both; }
.done .arrow { animation: none; opacity: .3; }
@keyframes pop { from { opacity: 0; transform: scale(.6); } }
.leave { animation: fall .3s ease-in both; } @keyframes fall { to { opacity: 0; transform: translateY(14px) scale(.98); } }
</style></head><body><div class="card" id="card">
<div class="top"><span class="point"><svg class="arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg></span>
<span id="text">${line}</span></div>
<div class="row" id="row" draggable="true"><img src="${iconUrl}" draggable="false"><span>${name}</span>
<span class="grip">${t('Drag')}<svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><circle cx="4" cy="3" r="1.1"/><circle cx="8" cy="3" r="1.1"/><circle cx="4" cy="6" r="1.1"/><circle cx="8" cy="6" r="1.1"/><circle cx="4" cy="9" r="1.1"/><circle cx="8" cy="9" r="1.1"/></svg></span>
<span class="check"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>${t('Allowed')}</span>
<img class="ghost" src="${iconUrl}" draggable="false">
<svg class="hand" viewBox="0 0 24 24"><path d="M5 3l14 8-6 1.6L10 19z" fill="#fff" stroke="#000" stroke-width="1.4" stroke-linejoin="round"/></svg>
</div></div>
<script>
const { ipcRenderer } = require('electron')
document.getElementById('row').addEventListener('dragstart', (e) => { e.preventDefault(); ipcRenderer.send('grant-dock:drag') })
ipcRenderer.on('grant-dock:side', (_e, side) => { document.getElementById('card').className = 'card ' + side })
ipcRenderer.on('grant-dock:done', (_e, text) => {
  document.getElementById('card').classList.add('done'); document.getElementById('text').innerHTML = text
  setTimeout(() => document.getElementById('card').classList.add('leave'), 1100)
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
 * Shows the bar on System Settings while it waits for `granted` to turn
 * true, which it checks itself; calls `onGranted` then. Another call
 * replaces the one before.
 */
export async function showGrantDock(what: string, granted: () => boolean, onGranted: () => void): Promise<void> {
  if (process.platform !== 'darwin') return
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
    width: 600,
    height: HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    vibrancy: 'popover',
    visualEffectState: 'active',
    roundedCorners: true,
    hasShadow: true,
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
    // Our own page, no remote content: a two-line script asks the main process to start the drag.
    webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false },
  })
  dock = window
  window.on('closed', () => {
    if (dock === window) stopGrantDock()
  })
  window.setAlwaysOnTop(true, 'floating')
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page(name, what, icon?.toDataURL() ?? ''))}`)

  let seen = false
  let missing = 0
  let placed: Side | null = null
  // The page hears where it is once it has loaded.
  window.webContents.on('did-finish-load', () => {
    placed = null
  })
  let finished = false
  let inFlight = false
  const started = Date.now()
  const tick = async (): Promise<void> => {
    if (inFlight || dock !== window || finished || window.isDestroyed()) return
    inFlight = true
    try {
      if (granted()) {
        finished = true
        onGranted()
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send('grant-dock:done', tf('{} can now use {}', name, what))
        }
        setTimeout(() => dock === window && stopGrantDock(), 1500)
        return
      }
      // Ten minutes at most; and gone with System Settings.
      if (Date.now() - started > 10 * 60_000) return stopGrantDock()
      const frame = await settingsFrame()
      if (dock !== window || finished || window.isDestroyed()) return
      if (!frame) {
        if (seen && ++missing > 4) return stopGrantDock()
        window.hide()
        return
      }
      seen = true
      missing = 0
      const area = screen.getDisplayMatching(frame).workArea
      const { side, bounds: at } = placeDock(frame, area)
      const bounds = {
        x: Math.round(at.x),
        y: Math.round(at.y),
        width: Math.round(at.width),
        height: Math.round(at.height),
      }
      if (side !== placed) {
        placed = side
        if (!window.webContents.isDestroyed()) {
          window.webContents.send('grant-dock:side', side)
        }
      }
      if (window.isDestroyed()) return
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
