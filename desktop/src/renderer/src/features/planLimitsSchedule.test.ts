import { describe, expect, it } from 'vitest'
import { defaultSettings } from '@/store/settings'
import type { ProviderUsage } from './pages/records'
import { automaticReadDue, resetPassedBetween } from './planLimitsSchedule'

const NOW = Date.parse('2026-12-31T12:00:00Z')
const MINUTE = 60_000

const listResettingAt = (at: number): ProviderUsage[] => [
  {
    id: 'claude',
    name: 'Claude',
    windows: [{ id: '5h', label: 'Session', used: 40, resetsAt: new Date(at).toISOString() }],
  },
]

describe('planLimitsSchedule', () => {
  it('reads nothing by itself unless an interval is chosen', () => {
    expect(defaultSettings.usageRefreshEvery).toBe('manual')
    const passed = { list: listResettingAt(NOW - MINUTE), at: NOW - 600 * MINUTE }
    for (const reading of [undefined, passed])
      expect(automaticReadDue({ every: 'manual', reading, triedAt: 0, now: NOW })).toBe(false)
  })

  it('reads once the chosen interval has passed since the last reading', () => {
    const readAgo = (minutes: number) => ({ list: [], at: NOW - minutes * MINUTE })
    const due = (every: '5m' | '10m' | '30m' | 'hour', minutes: number) =>
      automaticReadDue({ every, reading: readAgo(minutes), triedAt: 0, now: NOW })
    expect([due('5m', 4), due('5m', 5)]).toEqual([false, true])
    expect([due('10m', 9), due('10m', 10)]).toEqual([false, true])
    expect([due('30m', 29), due('30m', 30)]).toEqual([false, true])
    expect([due('hour', 59), due('hour', 60)]).toEqual([false, true])
    expect(automaticReadDue({ every: 'hour', reading: undefined, triedAt: 0, now: NOW })).toBe(true)
  })

  it('waits the interval out again after a reading that failed', () => {
    const failed = (minutes: number) =>
      automaticReadDue({ every: '10m', reading: undefined, triedAt: NOW - minutes * MINUTE, now: NOW })
    expect([failed(1), failed(10)]).toEqual([false, true])
  })

  it('reads early, and once, when a window resets', () => {
    const reading = { list: listResettingAt(NOW - 1_000), at: NOW - 2 * MINUTE }
    expect(automaticReadDue({ every: 'hour', reading, triedAt: 0, now: NOW })).toBe(true)
    expect(automaticReadDue({ every: 'hour', reading, triedAt: NOW - 500, now: NOW })).toBe(false)
    expect(resetPassedBetween(listResettingAt(NOW + 1_000), NOW - MINUTE, NOW)).toBe(false)
  })
})
