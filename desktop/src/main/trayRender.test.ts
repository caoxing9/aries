import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { decodePngAlpha, drawTrayText, renderTrayPillPng } from './trayRender'

vi.mock('electron', () => ({
  app: { name: 'Aries', isPackaged: false, on: () => {} },
  autoUpdater: { on: () => {} },
  BrowserWindow: { getFocusedWindow: () => null },
  ipcMain: { handle: () => {}, on: () => {} },
  Menu: { setApplicationMenu: () => {}, buildFromTemplate: () => ({}) },
  nativeTheme: { shouldUseDarkColors: false },
  screen: {
    getAllDisplays: () => [],
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 820 } }),
  },
  shell: { openExternal: () => {}, showItemInFolder: () => {} },
}))

const { menuUpdateKey } = await import('./menu')
const { sendToWindow } = await import('./window')

describe('trayRender', () => {
  it('decodes trayTemplate@2x.png and renders valid 2x Retina pill PNGs without Chromium', () => {
    const raw = readFileSync(join(import.meta.dirname, '../../resources/tray/trayTemplate@2x.png'))
    const mark = decodePngAlpha(raw)
    expect(mark).not.toBeNull()
    expect(mark?.width).toBe(36)
    expect(mark?.height).toBe(36)

    const one = renderTrayPillPng({ waiting: 0, running: 2, failed: 0, limited: 0, done: 0, side: 'left' }, mark)
    const many = renderTrayPillPng({ waiting: 1, running: 12, failed: 3, limited: 1, done: 4, side: 'right' }, mark)
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    expect(one.subarray(0, 8).equals(sig)).toBe(true)
    expect(many.subarray(0, 8).equals(sig)).toBe(true)
    expect(one.readUInt32BE(20)).toBe(44)
    expect(many.readUInt32BE(20)).toBe(44)
    expect(many.readUInt32BE(16)).toBeGreaterThan(one.readUInt32BE(16))

    const narrow = renderTrayPillPng({ waiting: 11, running: 0, failed: 0, limited: 0, done: 0, side: 'left' }, mark)
    const wide = renderTrayPillPng({ waiting: 88, running: 0, failed: 0, limited: 0, done: 0, side: 'left' }, mark)
    expect(narrow.readUInt32BE(16)).toBeLessThan(wide.readUInt32BE(16))

    const canvas = new Uint8Array(260 * 44 * 4)
    const advance = drawTrayText(canvas, 260, 44, '0123456789+', 4)
    expect(advance).toBeGreaterThan(180)
    let lit = 0
    for (let i = 3; i < canvas.length; i += 4) if (canvas[i] > 128) lit += 1
    expect(lit).toBeGreaterThan(500)
  })
})

describe('menuUpdateKey', () => {
  it('maps idle, checking, error, and unsupported to the same menu key to avoid NSMenu rebuilds', () => {
    expect(menuUpdateKey({ status: 'idle' })).toBe('check')
    expect(menuUpdateKey({ status: 'checking' })).toBe('check')
    expect(menuUpdateKey({ status: 'error', message: 'offline' })).toBe('check')
    expect(menuUpdateKey({ status: 'unsupported', reason: 'dev' })).toBe('check')
    expect(menuUpdateKey({ status: 'downloading', version: '1.2.3', percent: 10 })).toBe('downloading:1.2.3')
    expect(menuUpdateKey({ status: 'downloading', version: '1.2.3', percent: 50 })).toBe('downloading:1.2.3')
    expect(menuUpdateKey({ status: 'ready', version: '1.2.3' })).toBe('ready:1.2.3:')
    expect(menuUpdateKey({ status: 'ready', version: '1.2.3', fetching: '1.2.4' })).toBe('ready:1.2.3:1.2.4')
  })
})

describe('window sendToWindow pending queue', () => {
  it('registers one did-finish-load listener, bounds queued messages, and guards against destroyed contents', () => {
    let destroyed = false
    const handlers = new Map<string, (() => void)[]>()
    const sent: [string, unknown[]][] = []
    const contents = {
      isDestroyed: () => destroyed,
      isLoading: () => true,
      once: vi.fn((event: string, fn: () => void) => {
        const list = handlers.get(event) ?? []
        list.push(fn)
        handlers.set(event, list)
      }),
      send: (channel: string, ...args: unknown[]) => sent.push([channel, args]),
    }
    const win = { isDestroyed: () => destroyed, webContents: contents } as unknown as Electron.BrowserWindow

    for (let i = 0; i < 80; i++) sendToWindow(win, 'evt', i)
    expect(handlers.get('did-finish-load')?.length).toBe(1)
    handlers.get('did-finish-load')?.[0]()
    expect(sent).toHaveLength(64)
    expect(sent[0]).toEqual(['evt', [16]])
    expect(sent[63]).toEqual(['evt', [79]])

    sent.length = 0
    sendToWindow(win, 'after', 1)
    destroyed = true
    handlers.get('did-finish-load')?.[1]()
    expect(sent).toHaveLength(0)
  })
})
