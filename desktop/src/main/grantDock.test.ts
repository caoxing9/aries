import { afterEach, describe, expect, it, vi } from 'vitest'

const createdWindows: MockWindow[] = []
const execFileCalls: Array<(frame?: Record<string, unknown> | null) => void> = []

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
    execFileCalls.push((frame = { x: 200, y: 100, width: 700, height: 500, active: true }) =>
      cb(null, JSON.stringify(frame)),
    )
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

const { FAST_POLL_MS, GRANT_POLL_MS, IDLE_POLL_MS, STABLE_POLL_MS, placeDock, showGrantDock, stopGrantDock } =
  await import('./grantDock')

const area = { x: 0, y: 25, width: 1440, height: 875 }

describe('placeDock', () => {
  it('goes under the window when there is room, hiding none of the list', () => {
    const { side, bounds } = placeDock({ x: 300, y: 100, width: 700, height: 500 }, area)
    expect(side).toBe('below')
    expect(bounds.y).toBeGreaterThanOrEqual(600)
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

describe.skipIf(process.platform !== 'darwin')('showGrantDock concurrency & adaptive polling', () => {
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

    vi.advanceTimersByTime(1600)
    expect(execFileCalls).toHaveLength(1)

    execFileCalls[0]()
    await Promise.resolve()
    await Promise.resolve()
    vi.advanceTimersByTime(FAST_POLL_MS)
    expect(execFileCalls).toHaveLength(2)
  })

  it('backs off when the frame stabilizes, speeds up on move, and pauses when inactive', async () => {
    vi.useFakeTimers()
    const run = showGrantDock([step('Accessibility')], () => {})
    pendingThumbs[0](null)
    await run
    const [window] = createdWindows

    execFileCalls[0]({ x: 200, y: 100, width: 700, height: 500, active: true })
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS)
    expect(execFileCalls).toHaveLength(2)

    execFileCalls[1]({ x: 200, y: 100, width: 700, height: 500, active: true })
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS)
    expect(execFileCalls).toHaveLength(3)

    execFileCalls[2]({ x: 200, y: 100, width: 700, height: 500, active: true })
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS)
    expect(execFileCalls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(STABLE_POLL_MS - FAST_POLL_MS)
    expect(execFileCalls).toHaveLength(4)

    execFileCalls[3]({ x: 240, y: 100, width: 700, height: 500, active: true })
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS)
    expect(execFileCalls).toHaveLength(5)

    execFileCalls[4]({ x: 240, y: 100, width: 700, height: 500, active: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(window.visible).toBe(false)
    await vi.advanceTimersByTimeAsync(STABLE_POLL_MS)
    expect(execFileCalls).toHaveLength(5)
    await vi.advanceTimersByTimeAsync(IDLE_POLL_MS - STABLE_POLL_MS)
    expect(execFileCalls).toHaveLength(6)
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
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS)
    expect(onGranted).toHaveBeenCalledTimes(1)
    expect(last()).toMatchObject({ step: 0, done: true, line: 'Aries can now use Accessibility' })
    await vi.advanceTimersByTimeAsync(1100)
    expect(steps[1].open).toHaveBeenCalledTimes(1)
    expect(last()).toMatchObject({ step: 1, done: false, hint: 'For Screen Recording' })
    expect(window.destroyed).toBe(false)

    second = true
    execFileCalls.forEach((answer) => answer())
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS)
    expect(onGranted).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1100)
    expect(last()).toMatchObject({ leaving: true })
    await vi.advanceTimersByTimeAsync(400)
    expect(window.destroyed).toBe(true)
  })

  it('polls fast before System Settings appears and checks granted() on a decoupled 300ms timer', async () => {
    vi.useFakeTimers()
    let isGranted = false
    const onGranted = vi.fn()
    const run = showGrantDock([step('Accessibility', () => isGranted)], onGranted)
    pendingThumbs[0](null)
    await run

    expect(FAST_POLL_MS).toBe(300)
    expect(STABLE_POLL_MS).toBe(650)
    expect(execFileCalls).toHaveLength(1)

    execFileCalls[0](null)
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS)
    expect(execFileCalls).toHaveLength(2)

    execFileCalls[1]({ x: 200, y: 100, width: 700, height: 500, active: false })
    await vi.advanceTimersByTimeAsync(0)
    isGranted = true
    await vi.advanceTimersByTimeAsync(GRANT_POLL_MS)
    expect(onGranted).toHaveBeenCalledTimes(1)
    expect(execFileCalls).toHaveLength(2)
  })
})
