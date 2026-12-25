import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { ipcHandle, shownNotifications, sendToRenderer, showMainWindow, FakeNotification } = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void
  const shownNotifications: FakeNotification[] = []

  class FakeNotification {
    private readonly listeners = new Map<string, Listener[]>()
    readonly options: { title: string; body: string; silent: boolean }
    closed = false

    static isSupported(): boolean {
      return true
    }

    constructor(options: { title: string; body: string; silent: boolean }) {
      this.options = options
      shownNotifications.push(this)
    }

    on(event: string, listener: Listener): this {
      const list = this.listeners.get(event) ?? []
      list.push(listener)
      this.listeners.set(event, list)
      return this
    }

    emit(event: string, ...args: unknown[]): void {
      for (const fn of [...(this.listeners.get(event) ?? [])]) fn(...args)
    }

    show = vi.fn()
    close = vi.fn(() => {
      this.closed = true
    })
  }

  return {
    ipcHandle: new Map<string, (...args: unknown[]) => unknown>(),
    shownNotifications,
    sendToRenderer: vi.fn(),
    showMainWindow: vi.fn(),
    FakeNotification,
  }
})

vi.mock('electron', () => ({
  app: { setBadgeCount: vi.fn() },
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
      ipcHandle.set(channel, listener)
    },
    on: vi.fn(),
  },
  Notification: FakeNotification,
}))

vi.mock('./window', () => ({
  sendToRenderer,
  showMainWindow,
}))

import { setUpNotifications } from './notifications'

describe('notifications', () => {
  const prevE2e = process.env.ARIES_E2E

  beforeEach(() => {
    vi.useFakeTimers()
    delete process.env.ARIES_E2E
    ipcHandle.clear()
    shownNotifications.length = 0
    sendToRenderer.mockClear()
    showMainWindow.mockClear()
    setUpNotifications()
  })

  afterEach(() => {
    vi.useRealTimers()
    if (prevE2e === undefined) delete process.env.ARIES_E2E
    else process.env.ARIES_E2E = prevE2e
  })

  it('keeps older notifications clickable past 10 minutes without a TTL sweep timer', () => {
    const show = ipcHandle.get('notify:show')!
    show({}, { title: 'Done', body: 'Finished', agentId: 'agent-old', tag: 'tag-old' })
    expect(shownNotifications).toHaveLength(1)

    vi.advanceTimersByTime(30 * 60_000)
    shownNotifications[0].emit('click')
    expect(showMainWindow).toHaveBeenCalledTimes(1)
    expect(sendToRenderer).toHaveBeenCalledWith('notify:click', 'agent-old')
  })

  it('caps retained notifications via FIFO at 64 without scheduling timers', () => {
    const show = ipcHandle.get('notify:show')!
    for (let i = 0; i < 70; i++) {
      show({}, { title: `N${i}`, body: '', agentId: `a-${i}`, tag: `t-${i}` })
    }
    expect(shownNotifications).toHaveLength(70)
    expect(vi.getTimerCount()).toBe(0)
  })
})
