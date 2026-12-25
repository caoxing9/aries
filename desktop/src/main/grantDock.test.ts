import { afterEach, describe, expect, it, vi } from 'vitest'

const createdWindows: MockWindow[] = []
const execFileCalls: Array<() => void> = []

class MockWindow {
  destroyed = false
  visible = false
  bounds = { x: 0, y: 0, width: 600, height: 160 }
  webContents = {
    on: vi.fn(),
    send: vi.fn(),
    isDestroyed: () => this.destroyed,
  }
  constructor() {
    createdWindows.push(this)
  }
  on = vi.fn()
  setAlwaysOnTop = vi.fn()
  setVisibleOnAllWorkspaces = vi.fn()
  loadURL = vi.fn().mockResolvedValue(undefined)
  isDestroyed = () => this.destroyed
  destroy = vi.fn(() => {
    this.destroyed = true
  })
  hide = vi.fn(() => {
    this.visible = false
  })
  isVisible = () => this.visible
  showInactive = vi.fn(() => {
    this.visible = true
  })
  getBounds = () => this.bounds
  setBounds = vi.fn((b: { x: number; y: number; width: number; height: number }) => {
    this.bounds = b
  })
}

let pendingThumbs: Array<(value: null) => void> = []

vi.mock('node:child_process', () => ({
  execFile: vi.fn((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, out: string) => void) => {
    execFileCalls.push(() => cb(null, JSON.stringify({ x: 200, y: 100, width: 700, height: 500 })))
  }),
}))

vi.mock('electron', () => ({
  app: {
    getName: () => 'Aries',
    getPath: () => '/Applications/Aries.app/Contents/MacOS/Aries',
  },
  BrowserWindow: MockWindow,
  ipcMain: { on: () => {}, handle: () => {} },
  nativeImage: {
    createThumbnailFromPath: vi.fn(
      () =>
        new Promise<null>((resolve) => {
          pendingThumbs.push(resolve)
        }),
    ),
  },
  screen: {
    getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
  },
}))

const { placeDock, showGrantDock, stopGrantDock } = await import('./grantDock')

const area = { x: 0, y: 25, width: 1440, height: 875 }

describe('placeDock', () => {
  it('goes under the window when there is room, hiding none of the list', () => {
    const { side, bounds } = placeDock({ x: 300, y: 100, width: 700, height: 500 }, area)
    expect(side).toBe('below')
    expect(bounds.y).toBeGreaterThanOrEqual(600)
    // Centred under the list, right of the sidebar.
    expect(bounds.x + bounds.width / 2).toBe(300 + (700 + 232) / 2)
  })

  it('stays on the screen under a window half off it', () => {
    const { bounds } = placeDock({ x: 1200, y: 100, width: 700, height: 500 }, area)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(1440)
  })

  it('goes beside a window that reaches the bottom of the screen', () => {
    const right = placeDock({ x: 100, y: 60, width: 700, height: 830 }, area)
    expect(right.side).toBe('right')
    expect(right.bounds.x).toBeGreaterThanOrEqual(800)
    const left = placeDock({ x: 700, y: 60, width: 700, height: 830 }, area)
    expect(left.side).toBe('left')
    expect(left.bounds.x + left.bounds.width).toBeLessThanOrEqual(700)
  })

  it('stays inside a window that fills the screen', () => {
    expect(placeDock({ x: 0, y: 25, width: 1440, height: 875 }, area).side).toBe('inside')
  })
})

const step = (what: string, granted = () => false) => ({
  what,
  hint: `For ${what}`,
  granted,
  open: vi.fn().mockResolvedValue(undefined),
})

describe.skipIf(process.platform !== 'darwin')('showGrantDock concurrency & inFlight guards', () => {
  afterEach(() => {
    stopGrantDock()
    createdWindows.length = 0
    execFileCalls.length = 0
    pendingThumbs = []
    vi.useRealTimers()
  })

  it('bails out superseded concurrent showGrantDock calls without leaking BrowserWindows', async () => {
    const first = showGrantDock([step('Accessibility')], () => {})
    const second = showGrantDock([step('Screen Recording')], () => {})
    expect(pendingThumbs).toHaveLength(2)
    // First thumbnail resolves AFTER the second call started -> must bail out.
    pendingThumbs[0](null)
    await first
    expect(createdWindows).toHaveLength(0)

    pendingThumbs[1](null)
    await second
    expect(createdWindows).toHaveLength(1)
  })

  it('prevents overlapping osascript polls while a tick is still in flight', async () => {
    vi.useFakeTimers()
    const run = showGrantDock([step('Accessibility')], () => {})
    pendingThumbs[0](null)
    await run
    expect(execFileCalls).toHaveLength(1)

    // Advance across multiple 400ms intervals while the first osascript call hasn't returned.
    vi.advanceTimersByTime(1600)
    expect(execFileCalls).toHaveLength(1)

    // Complete the in-flight call; the next interval tick may now run.
    execFileCalls[0]()
    await Promise.resolve()
    await Promise.resolve()
    vi.advanceTimersByTime(400)
    expect(execFileCalls).toHaveLength(2)
  })
  it('goes on to the next missing grant, then leaves', async () => {
    vi.useFakeTimers()
    let first = false
    let second = false
    const steps = [step('Accessibility', () => first), step('Screen Recording', () => second)]
    const onGranted = vi.fn()
    const run = showGrantDock(steps, onGranted)
    pendingThumbs[0](null)
    await run
    const [window] = createdWindows
    const last = () => window.webContents.send.mock.lastCall?.[1]
    execFileCalls[0]()
    await vi.advanceTimersByTimeAsync(0)
    expect(window.visible).toBe(true)

    first = true
    await vi.advanceTimersByTimeAsync(400)
    expect(onGranted).toHaveBeenCalledTimes(1)
    expect(last()).toMatchObject({ step: 0, done: true, line: 'Aries can now use Accessibility' })
    await vi.advanceTimersByTimeAsync(1100)
    expect(steps[1].open).toHaveBeenCalledTimes(1)
    expect(last()).toMatchObject({ step: 1, done: false, hint: 'For Screen Recording' })
    expect(window.destroyed).toBe(false)

    second = true
    execFileCalls.forEach((answer) => answer())
    await vi.advanceTimersByTimeAsync(400)
    expect(onGranted).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1100)
    expect(last()).toMatchObject({ leaving: true })
    await vi.advanceTimersByTimeAsync(400)
    expect(window.destroyed).toBe(true)
  })
})
