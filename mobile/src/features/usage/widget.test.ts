import { describe, expect, it, vi } from 'vitest'
import type { ProviderUsage, Report, Stats, Totals } from '@aries/core/usage'

vi.mock('../../../modules/aries-widgets', () => ({
  widgetsSupported: () => false,
  readWidgetSnapshot: () => '',
  writeWidgetSnapshot: () => {},
}))

const { nextSnapshot, widgetAccounts, widgetUsage } = await import('./widget')

const totals = (tokens: number, cost = 0, unpriced = 0): Totals => ({
  tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 },
  cost,
  unpriced,
  responses: 1,
})

const stats = (days: number[], models: [string, number][] = []): Stats => ({
  totals: totals(
    days.reduce((s, d) => s + d, 0),
    1.234,
  ),
  models: models.map(([model, tokens]) => ({ source: 'claude', model, priced: true, totals: totals(tokens) })),
  days: days.map((d) => totals(d)),
})

describe('widgetAccounts', () => {
  it('keeps the 5-hour and general weekly windows, left in percent, resets in seconds', () => {
    const list: ProviderUsage[] = [
      {
        id: 'claude',
        family: 'claude',
        name: 'Claude',
        windows: [
          { id: 'five_hour', label: '5h', kind: 'session', used: 40, resetsAt: '2026-12-17T10:00:00Z' },
          { id: 'seven_day', label: 'Weekly', kind: 'weekly', used: 12.34 },
          { id: 'weekly_model_opus', label: 'Opus weekly', kind: 'weekly', used: 90 },
        ],
      },
    ]
    expect(widgetAccounts(list)).toEqual([
      {
        id: 'claude',
        name: 'Claude',
        family: 'claude',
        windows: [{ left: 60, resets: Date.parse('2026-12-17T10:00:00Z') / 1000 }, { left: 87.7 }],
      },
    ])
  })

  it('falls back to the monthly windows, and leaves out an account with no reading', () => {
    const list: ProviderUsage[] = [
      { id: 'grok', name: 'Grok', windows: [{ id: 'month', label: 'Monthly', kind: 'monthly', used: 5 }] },
      { id: 'broken', name: 'Broken', error: 'signed out', windows: [] },
    ]
    expect(widgetAccounts(list)).toEqual([{ id: 'grok', name: 'Grok', family: 'grok', windows: [{ left: 95 }] }])
  })
})

describe('widgetUsage', () => {
  it('sums each day, and ranks the models by tokens with the rest as other', () => {
    const month = stats(
      [1, 2, 3],
      [
        ['a', 10],
        ['b', 30],
        ['a', 5],
        ['c', 1],
        ['d', 2],
      ],
    )
    const report: Report = { today: stats([3]), week: stats([1, 2, 3]), month, lastDay: 20_000, files: 1 }
    const usage = widgetUsage(report)
    expect(usage.days).toEqual([1, 2, 3])
    expect(usage.today.tokens).toBe(3)
    expect(usage.month.cost).toBe(1.23)
    expect(usage.models).toEqual([
      { name: 'b', tokens: 30 },
      { name: 'a', tokens: 15 },
      { name: 'd', tokens: 2 },
    ])
    expect(usage.other).toBe(0)
  })
})

describe('nextSnapshot', () => {
  const report: Report = { today: stats([3]), week: stats([3]), month: stats([3]), lastDay: 1, files: 1 }
  const limits: ProviderUsage[] = [{ id: 'codex', name: 'Codex', windows: [{ id: '5h', label: '5h', used: 10 }] }]
  const now = { host: 'h1', hostName: 'Mac', zh: true, at: 100 }

  it('keeps the part not read this time from the same computer, with its own time', () => {
    const first = nextSnapshot(null, now, limits, null)
    const second = nextSnapshot(first, { ...now, at: 200 }, null, report)
    expect(second.accounts).toEqual(first.accounts)
    expect(second.accountsAt).toBe(100)
    expect(second.usageAt).toBe(200)
  })

  it('starts over for another computer', () => {
    const first = nextSnapshot(null, now, limits, report)
    const other = nextSnapshot(first, { ...now, host: 'h2' }, null, report)
    expect(other.accounts).toBeUndefined()
    expect(other.usage).toBeDefined()
  })
})
