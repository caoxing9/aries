import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProviderUsage } from '@aries/core/usage'

const stored = new Map<string, string>()
let deferredRead: { resolve: (text: string) => void } | null = null
let writeCalls: string[] = []
let limitsResponse: ProviderUsage[] = []

class MockFile {
  readonly uri: string
  constructor(dir: { uri: string }, name: string) {
    this.uri = `${dir.uri}/${name}`
  }
  get exists() {
    return stored.has(this.uri) || deferredRead !== null
  }
  async text() {
    if (deferredRead) {
      return await new Promise<string>((resolve) => {
        deferredRead!.resolve = resolve
      })
    }
    return stored.get(this.uri) ?? ''
  }
  async write(content: string) {
    writeCalls.push(content)
    stored.set(this.uri, content)
  }
}

vi.mock('expo-file-system', () => ({
  File: MockFile,
  Paths: { document: { uri: 'file:///doc' } },
}))
vi.mock('@/lib/app', () => ({
  session: () => null,
  useActive: { getState: () => ({ foreground: false, session: null }), subscribe: () => () => {} },
}))
vi.mock('@/lib/hosts', () => ({
  useHosts: { getState: () => ({ current: 'host-a', hosts: [{ id: 'host-a', name: 'Mac' }] }) },
}))
vi.mock('@/lib/i18n', () => ({ isZh: () => false }))
vi.mock('@/lib/notice', () => ({ notify: () => {} }))
vi.mock('../../../modules/aries-widgets', () => ({ widgetsSupported: () => false }))
vi.mock('./widget', () => ({ saveForWidgets: () => {} }))
vi.mock('./api', () => ({
  UsageUnavailable: class UsageUnavailable extends Error {},
  hostUsage: async () => null,
  planLimits: async () => limitsResponse,
  resetCredits: async () => [],
  spendResetCredit: async () => ({}),
}))

beforeEach(() => {
  stored.clear()
  deferredRead = null
  writeCalls = []
  limitsResponse = []
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('usage store history loading vs idle saving', () => {
  it('awaits loadHistory before recordLimits writes and persists merged history from latest state', async () => {
    const priorAt = Math.floor(Date.now() / 1000) - 3600
    const priorHistory = {
      'host-a/claude/five_hour': [{ at: priorAt, pct: 15, resets: null }],
    }
    deferredRead = { resolve: () => {} }
    limitsResponse = [
      {
        id: 'claude',
        family: 'claude',
        name: 'Claude',
        windows: [{ id: 'five_hour', label: '5h', kind: 'session', used: 42 }],
      },
    ]

    const { refreshUsage, useUsage } = await import('./store')
    refreshUsage()

    await Promise.resolve()
    await Promise.resolve()
    vi.advanceTimersByTime(100)
    expect(writeCalls).toHaveLength(0)

    deferredRead.resolve(JSON.stringify(priorHistory))
    for (let i = 0; i < 6; i++) await Promise.resolve()

    const points = useUsage.getState().history['host-a/claude/five_hour']
    expect(points).toHaveLength(2)
    expect(points[0]).toEqual({ at: priorAt, pct: 15, resets: null })
    expect(points[1]?.pct).toBe(42)

    vi.advanceTimersByTime(100)
    expect(writeCalls).toHaveLength(1)
    const persisted = JSON.parse(writeCalls[0]) as Record<string, { at: number; pct: number }[]>
    expect(persisted['host-a/claude/five_hour']).toHaveLength(2)
    expect(persisted['host-a/claude/five_hour'][0]?.at).toBe(priorAt)
    expect(persisted['host-a/claude/five_hour'][1]?.pct).toBe(42)
  })
})
