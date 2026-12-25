import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { ipcOn, ipcHandle, createdWindows, createdTrays, FakeBrowserWindow, FakeTray } = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void
  const createdWindows: FakeBrowserWindow[] = []
  const createdTrays: FakeTray[] = []

  class SimpleEmitter {
    private readonly listeners = new Map<string, Listener[]>()
    on(event: string, listener: Listener): this {
      const list = this.listeners.get(event) ?? []
      list.push(listener)
      this.listeners.set(event, list)
      return this
    }
    once(event: string, listener: Listener): this {
      const wrapped: Listener = (...args) => {
        this.off(event, wrapped)
        listener(...args)
      }
      return this.on(event, wrapped)
    }
    off(event: string, listener: Listener): this {
      const list = this.listeners.get(event)
      if (!list) return this
      this.listeners.set(
        event,
        list.filter((fn) => fn !== listener),
      )
      return this
    }
    emit(event: string, ...args: unknown[]): void {
      for (const fn of [...(this.listeners.get(event) ?? [])]) fn(...args)
    }
  }

  class FakeWebContents {
    send = vi.fn()
  }

  class FakeBrowserWindow extends SimpleEmitter {
    readonly webContents = new FakeWebContents()
    private visible = false
    private destroyed = false
    private bounds = { x: 0, y: 0, width: 440, height: 120 }
    show = vi.fn(() => {
      this.visible = true
    })
    showInactive = vi.fn(() => {
      this.visible = true
    })
    hide = vi.fn(() => {
      this.visible = false
    })
    destroy = vi.fn(() => {
      this.destroyed = true
      this.visible = false
    })
    isVisible = () => this.visible
    isDestroyed = () => this.destroyed
    getBounds = () => ({ ...this.bounds })
    setBounds = vi.fn((next: { x: number; y: number; width: number; height: number }) => {
      this.bounds = { ...next }
    })
    setAlwaysOnTop = vi.fn()
    setVisibleOnAllWorkspaces = vi.fn()
    setIgnoreMouseEvents = vi.fn()
    invalidateShadow = vi.fn()
    loadURL = vi.fn().mockResolvedValue(undefined)
    loadFile = vi.fn().mockResolvedValue(undefined)

    constructor() {
      super()
      createdWindows.push(this)
    }
  }

  class FakeTray extends SimpleEmitter {
    setToolTip = vi.fn()
    setImage = vi.fn()
    getBounds = () => ({ x: 100, y: 0, width: 24, height: 24 })
    popUpContextMenu = vi.fn()
    destroy = vi.fn()

    constructor() {
      super()
      createdTrays.push(this)
    }
  }

  return {
    ipcOn: new Map<string, (...args: unknown[]) => void>(),
    ipcHandle: new Map<string, (...args: unknown[]) => unknown>(),
    createdWindows,
    createdTrays,
    FakeBrowserWindow,
    FakeTray,
  }
})

vi.mock('electron', () => ({
  app: {
    name: 'Aries',
    isPackaged: false,
    getAppPath: () => '/tmp',
    whenReady: () => Promise.resolve(),
    on: vi.fn(),
    focus: vi.fn(),
    quit: vi.fn(),
  },
  BrowserWindow: FakeBrowserWindow,
  ipcMain: {
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      ipcOn.set(channel, listener)
    },
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
      ipcHandle.set(channel, listener)
    },
  },
  Menu: { buildFromTemplate: vi.fn(() => ({})) },
  nativeImage: {
    createFromPath: () => ({ setTemplateImage: vi.fn() }),
    createFromBuffer: () => ({}),
  },
  screen: {
    getAllDisplays: () => [
      {
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
        workArea: { x: 0, y: 24, width: 1440, height: 876 },
        internal: true,
      },
    ],
    getPrimaryDisplay: () => ({
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 24, width: 1440, height: 876 },
      internal: true,
    }),
    getDisplayMatching: () => ({
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 24, width: 1440, height: 876 },
    }),
    on: vi.fn(),
  },
  Tray: FakeTray,
}))

vi.mock('node:child_process', () => ({
  execFile: (_cmd: string, _args: string[], _opts: unknown, cb: (e: null, out: string) => void) => cb(null, '[]'),
}))

vi.mock('./window', () => ({
  mainWindow: () => null,
  sendToAll: vi.fn(),
  sendToWindow: vi.fn(),
  showMainWindow: vi.fn(),
}))

import { setUpIsland } from './island'

describe.skipIf(process.platform !== 'darwin')('island tray popover lifecycle', () => {
  const prevE2e = process.env.ARIES_E2E

  beforeEach(() => {
    vi.useFakeTimers()
    delete process.env.ARIES_E2E
    ipcOn.clear()
    ipcHandle.clear()
    createdWindows.length = 0
    createdTrays.length = 0
    setUpIsland()
  })

  afterEach(() => {
    ipcOn.get('island:menuBar')?.({}, false)
    vi.useRealTimers()
    if (prevE2e === undefined) delete process.env.ARIES_E2E
    else process.env.ARIES_E2E = prevE2e
  })

  it('keeps pending cold show armed on double-click before island:size without flashing unsized window', () => {
    ipcOn.get('island:menuBar')?.({}, true)
    expect(createdTrays).toHaveLength(1)
    const tray = createdTrays[0]

    tray.emit('click')
    expect(createdWindows).toHaveLength(1)
    const popover = createdWindows[0]
    expect(popover.show).not.toHaveBeenCalled()

    tray.emit('click')
    expect(popover.show).not.toHaveBeenCalled()

    ipcOn.get('island:size')?.({ sender: popover.webContents }, 240)
    expect(popover.show).toHaveBeenCalledTimes(1)
    expect(popover.getBounds().height).toBe(240)

    tray.emit('click')
    expect(popover.hide).toHaveBeenCalledTimes(1)
  })

  it('sends island:state before island:place on island:ready', () => {
    ipcOn.get('island:menuBar')?.({}, true)
    const sampleState = {
      rows: [],
      waiting: 1,
      running: 0,
      failed: 0,
      limited: 0,
      done: 0,
      zh: false,
      bump: 1,
      usage: [],
    }
    ipcOn.get('island:push')?.({}, sampleState)

    const tray = createdTrays[0]
    tray.emit('click')
    const popover = createdWindows[0]
    ipcOn.get('island:ready')?.({ sender: popover.webContents })

    const channels = popover.webContents.send.mock.calls.map(([ch]) => ch)
    expect(channels).toEqual(['island:state', 'island:place'])
  })

  it('warms popover lazily after idle and syncs dirty state before showing', () => {
    const stateA = { rows: [], waiting: 0, running: 1, failed: 0, limited: 0, done: 0, zh: false, bump: 1, usage: [] }
    const stateB = { rows: [], waiting: 2, running: 1, failed: 0, limited: 0, done: 0, zh: false, bump: 2, usage: [] }
    ipcOn.get('island:push')?.({}, stateA)
    ipcOn.get('island:menuBar')?.({}, true)
    const tray = createdTrays[0]

    expect(createdWindows).toHaveLength(0)
    vi.advanceTimersByTime(1500)
    expect(createdWindows).toHaveLength(1)
    const popover = createdWindows[0]
    expect(popover.show).not.toHaveBeenCalled()

    ipcOn.get('island:ready')?.({ sender: popover.webContents })
    ipcOn.get('island:size')?.({ sender: popover.webContents }, 160)
    expect(popover.show).not.toHaveBeenCalled()

    tray.emit('click')
    expect(popover.show).toHaveBeenCalledTimes(1)
    expect(popover.getBounds().height).toBe(160)

    popover.emit('blur')
    vi.advanceTimersByTime(400)
    ipcOn.get('island:push')?.({}, stateB)

    tray.emit('click')
    expect(popover.show).toHaveBeenCalledTimes(1)
    expect(popover.webContents.send).toHaveBeenLastCalledWith('island:state', stateB)

    ipcOn.get('island:size')?.({ sender: popover.webContents }, 220)
    expect(popover.show).toHaveBeenCalledTimes(2)
    expect(popover.getBounds().height).toBe(220)

    popover.emit('blur')
    vi.advanceTimersByTime(400)
    ipcOn.get('island:push')?.({}, { ...stateB, bump: 3 })
    tray.emit('click')
    expect(popover.show).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(150)
    expect(popover.show).toHaveBeenCalledTimes(3)
  })
})
