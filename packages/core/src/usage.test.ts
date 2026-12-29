import { describe, expect, it, vi } from 'vitest'
import {
  accountQuotaSummary,
  accountSummaryLeft,
  cacheHitRate,
  civil,
  compact,
  compactWindowParts,
  currentWindow,
  dayLabel,
  dollars,
  forecast,
  groupUsageByFamily,
  type LimitHistory,
  limitWindow,
  localDay,
  localOffset,
  recordLimit,
  rfc3339,
  sortUsageWindows,
  timeLabel,
  usageOf,
  windowLength,
  windowMatchesModel,
} from './usage'

describe('multi-provider usage model and family grouping', () => {
  const now = Date.parse('2026-12-10T04:00:00Z')
  const future = '2026-12-10T08:00:00Z'

  it('parses single-entry Antigravity payload with all model groups sorted canonically', () => {
    const [agy] = usageOf({
      providers: [
        {
          providerId: 'parker',
          family: 'antigravity',
          displayName: 'Parker',
          windows: [
            {
              id: '3p-weekly',
              kind: 'weekly',
              group: 'Claude and GPT models',
              label: 'Claude and GPT models · Weekly',
              usedPct: 64,
              resetsAt: future,
            },
            {
              id: 'gemini-weekly',
              kind: 'weekly',
              group: 'Gemini Models',
              label: 'Gemini Models · Weekly',
              usedPct: 12,
              resetsAt: future,
            },
            {
              id: '3p-5h',
              kind: 'session',
              group: 'Claude and GPT models',
              label: 'Claude and GPT models · 5h',
              usedPct: 100,
              resetsAt: future,
            },
            { id: 'gemini-5h', kind: 'session', group: 'Gemini Models', label: 'Gemini Models · 5h', usedPct: 0 },
          ],
        },
      ],
    })
    expect(agy.id).toBe('parker')
    expect(agy.family).toBe('antigravity')
    expect(agy.windows.map((w) => w.id)).toEqual(['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'])
    expect(compactWindowParts(agy.windows[0])).toEqual({ group: 'Gemini', cadence: '5h' })
    expect(compactWindowParts(agy.windows[3])).toEqual({ group: 'Claude/GPT', cadence: '7d' })
    expect(compactWindowParts({ id: 'weekly_model_opus', kind: 'weekly', label: 'Opus weekly' })).toEqual({
      group: 'Opus',
      cadence: '7d',
    })
    expect(compactWindowParts({ id: 'weekly_model_opus', kind: 'weekly', label: 'Weekly · Opus' })).toEqual({
      group: 'Opus',
      cadence: '7d',
    })
    expect(accountQuotaSummary(agy, now)).toEqual({ h5: 0, d7: 36, d30: null, effective: 0 })
    expect(accountSummaryLeft(agy, now)).toBe(0)
    expect(accountQuotaSummary(agy, now, 'gemini-4-neon')).toEqual({ h5: 100, d7: 88, d30: null, effective: 88 })
    expect(accountQuotaSummary(agy, now, 'claude-opus-4-6')).toEqual({ h5: 0, d7: 36, d30: null, effective: 0 })
  })

  it('folds legacy /2 and /3 split entries with matching account label while keeping unrelated entries separate', () => {
    const list = usageOf({
      providers: [
        {
          providerId: 'antigravity',
          displayName: 'Antigravity · Gemini models',
          windows: [
            { id: 'weekly', label: 'Weekly', usedPct: 75, resetsAt: future },
            { id: '5h', label: 'Session', usedPct: 92, resetsAt: future },
          ],
        },
        {
          providerId: 'antigravity/2',
          displayName: 'Antigravity · Claude and GPT models',
          windows: [{ id: 'weekly', label: 'Weekly', usedPct: 10, resetsAt: future }],
        },
        {
          providerId: 'antigravity/3',
          displayName: 'Antigravity · Extra models',
          windows: [{ id: 'weekly', label: 'Weekly', usedPct: 30, resetsAt: future }],
        },
        {
          providerId: 'foo',
          displayName: 'First · Paid',
          windows: [{ id: 'weekly', label: 'Weekly', usedPct: 10, resetsAt: future }],
        },
        {
          providerId: 'foo/2',
          displayName: 'Second',
          windows: [{ id: 'weekly', label: 'Weekly', usedPct: 20, resetsAt: future }],
        },
      ],
    })
    expect(list).toHaveLength(3)
    expect(list[0].id).toBe('antigravity')
    expect(list[0].family).toBe('antigravity')
    expect(list[0].name).toBe('Antigravity')
    expect(list[0].windows.map((w) => w.id)).toEqual(['gemini-5h', 'gemini-weekly', '3p-weekly', 'g3-weekly'])
    expect(list.slice(1).map((p) => p.id)).toEqual(['foo', 'foo/2'])
  })

  it('matches Antigravity model families in windowMatchesModel and limitWindow', () => {
    const [agy] = usageOf({
      providers: [
        {
          providerId: 'antigravity',
          family: 'antigravity',
          displayName: 'Antigravity',
          windows: [
            {
              id: 'gemini-5h',
              kind: 'session',
              group: 'Gemini Models',
              label: 'Gemini Models · 5h',
              usedPct: 92,
              resetsAt: future,
            },
            {
              id: '3p-5h',
              kind: 'session',
              group: 'Claude and GPT models',
              label: 'Claude and GPT models · 5h',
              usedPct: 10,
              resetsAt: future,
            },
          ],
        },
      ],
    })
    expect(windowMatchesModel('antigravity', agy.windows[0], 'gemini-4-neon')).toBe(true)
    expect(windowMatchesModel('antigravity', agy.windows[1], 'gemini-4-neon')).toBe(false)
    expect(windowMatchesModel('antigravity', agy.windows[1], 'claude-opus-5-5')).toBe(true)
    expect(windowMatchesModel('antigravity', agy.windows[1], 'o3-mini')).toBe(true)
    expect(windowMatchesModel('antigravity', agy.windows[0], 'custom-pro1')).toBe(true)
    expect(windowMatchesModel('antigravity', agy.windows[1], 'custom-pro1')).toBe(true)

    expect(limitWindow(agy, 5 * 3600, now, 'gemini-4-neon')?.pct).toBe(92)
    expect(limitWindow(agy, 5 * 3600, now, 'claude-opus-5-5')?.pct).toBe(10)
    expect(limitWindow(agy, 5 * 3600, now)?.pct).toBe(92)
  })

  it('groups multiple same-family accounts with aligned columns, pool averages, and health counts', () => {
    const list = usageOf({
      providers: [
        {
          providerId: 'antigravity',
          family: 'antigravity',
          displayName: 'Antigravity',
          windows: [
            {
              id: 'gemini-5h',
              kind: 'session',
              group: 'Gemini Models',
              label: 'Gemini Models · 5h',
              usedPct: 92,
              resetsAt: future,
            },
            {
              id: 'gemini-weekly',
              kind: 'weekly',
              group: 'Gemini Models',
              label: 'Gemini Models · Weekly',
              usedPct: 76,
              resetsAt: future,
            },
            {
              id: '3p-5h',
              kind: 'session',
              group: 'Claude and GPT models',
              label: 'Claude and GPT models · 5h',
              usedPct: 10,
              resetsAt: future,
            },
            {
              id: '3p-weekly',
              kind: 'weekly',
              group: 'Claude and GPT models',
              label: 'Claude and GPT models · Weekly',
              usedPct: 18,
              resetsAt: future,
            },
          ],
        },
        {
          providerId: 'parker',
          family: 'antigravity',
          displayName: 'Parker',
          windows: [
            { id: 'gemini-5h', kind: 'session', group: 'Gemini Models', label: 'Gemini Models · 5h', usedPct: 0 },
            {
              id: 'gemini-weekly',
              kind: 'weekly',
              group: 'Gemini Models',
              label: 'Gemini Models · Weekly',
              usedPct: 12,
              resetsAt: future,
            },
            {
              id: '3p-5h',
              kind: 'session',
              group: 'Claude and GPT models',
              label: 'Claude and GPT models · 5h',
              usedPct: 100,
              resetsAt: future,
            },
            {
              id: '3p-weekly',
              kind: 'weekly',
              group: 'Claude and GPT models',
              label: 'Claude and GPT models · Weekly',
              usedPct: 64,
              resetsAt: future,
            },
          ],
        },
        {
          providerId: 'codex',
          family: 'codex',
          displayName: 'Codex',
          windows: [
            { id: 'primary', kind: 'session', label: 'Session', usedPct: 20, resetsAt: future },
            { id: 'secondary', kind: 'weekly', label: 'Weekly', usedPct: 42, resetsAt: future },
          ],
        },
      ],
    })

    const groups = groupUsageByFamily(list, undefined, now)
    expect(groups.map((g) => [g.family, g.accounts.length])).toEqual([
      ['antigravity', 2],
      ['codex', 1],
    ])
    const agy = groups[0]
    expect(agy.columns.map((c) => [c.id, c.avgLeft])).toEqual([
      ['gemini-5h', 54],
      ['gemini-weekly', 56],
      ['3p-5h', 45],
      ['3p-weekly', 59],
    ])
    expect(agy.summaryLeft).toBe(56)
    expect(agy.lowCount).toBe(1)
    expect(agy.exhaustedCount).toBe(1)
    expect(groups[1].summaryLeft).toBe(58)
    expect(sortUsageWindows('codex', groups[1].columns).map((c) => c.id)).toEqual(['primary', 'secondary'])
  })

  it('does not falsely fold modern explicitly-typed accounts named team and team/2', () => {
    const list = usageOf({
      providers: [
        {
          providerId: 'team',
          family: 'codex',
          displayName: 'Team',
          windows: [{ id: 'secondary', kind: 'weekly', label: 'Weekly', usedPct: 20, resetsAt: future }],
        },
        {
          providerId: 'team/2',
          family: 'codex',
          displayName: 'Team 2',
          windows: [{ id: 'secondary', kind: 'weekly', label: 'Weekly', usedPct: 60, resetsAt: future }],
        },
      ],
    })
    expect(list).toHaveLength(2)
    expect(list.map((p) => p.id)).toEqual(['team', 'team/2'])
  })

  it('returns null instead of false exhaustion when a recognized Antigravity model pool is missing', () => {
    const [agy] = usageOf({
      providers: [
        {
          providerId: 'antigravity',
          family: 'antigravity',
          displayName: 'Antigravity',
          windows: [
            {
              id: 'gemini-5h',
              kind: 'session',
              group: 'Gemini',
              label: 'Gemini · 5h',
              usedPct: 100,
              resetsAt: future,
            },
          ],
        },
      ],
    })
    expect(limitWindow(agy, 5 * 3600, now, 'gemini-4-neon')?.pct).toBe(100)
    expect(limitWindow(agy, 5 * 3600, now, 'claude-opus-4-6')).toBeNull()
    expect(accountQuotaSummary(agy, now, 'claude-opus-4-6')).toEqual({
      h5: null,
      d7: null,
      d30: null,
      effective: null,
    })
  })

  it('surfaces an exhausted Claude model-scoped weekly limit when that model is selected', () => {
    const [claude] = usageOf({
      providers: [
        {
          providerId: 'claude',
          family: 'claude',
          displayName: 'Claude',
          windows: [
            { id: 'five_hour', kind: 'session', label: 'Session', usedPct: 20, resetsAt: future },
            { id: 'weekly', kind: 'weekly', label: 'Weekly', usedPct: 10, resetsAt: future },
            { id: 'weekly_model_opus', kind: 'weekly', label: 'Weekly · Opus', usedPct: 100, resetsAt: future },
            { id: 'weekly_surface_web', kind: 'weekly', label: 'Weekly · Web', usedPct: 100, resetsAt: future },
          ],
        },
      ],
    })
    expect(limitWindow(claude, 7 * 86_400, now, 'claude-opus-4-6')?.pct).toBe(100)
    expect(accountQuotaSummary(claude, now, 'claude-opus-4-6')).toEqual({ h5: 80, d7: 0, d30: null, effective: 0 })
    expect(limitWindow(claude, 7 * 86_400, now, 'claude-sonnet-4-6')?.pct).toBe(10)
    expect(accountQuotaSummary(claude, now, 'claude-sonnet-4-6')).toEqual({ h5: 80, d7: 90, d30: null, effective: 80 })
    expect(accountQuotaSummary(claude, now)).toEqual({ h5: 80, d7: 90, d30: null, effective: 80 })
  })

  it('populates d30 for monthly-only providers like Grok monthly plans', () => {
    const [grok] = usageOf({
      providers: [
        {
          providerId: 'grok',
          family: 'grok',
          displayName: 'Grok',
          windows: [{ id: 'monthly', kind: 'monthly', label: 'Monthly', usedPct: 42, resetsAt: future }],
        },
      ],
    })
    expect(accountQuotaSummary(grok, now)).toEqual({ h5: null, d7: null, d30: 58, effective: 58 })
  })
})

describe('usage formatting and limit history', () => {
  const DAY = 86_400
  const H = 3600

  it('says numbers short', () => {
    expect(compact(950)).toBe('950')
    expect(compact(12_345)).toBe('12.3K')
    expect(compact(4_560_000)).toBe('4.56M')
    expect(dollars(3.456)).toBe('$3.46')
    expect(dollars(12_345.6)).toBe('$12,346')
    expect(cacheHitRate({ input: 10, output: 5, cacheRead: 80, cacheWrite: 10 })).toBe(0.8)
    expect(civil(0)).toEqual([1970, 1, 1])
    expect(dayLabel(Math.floor(1_794_035_289 / DAY))).toBe('11-07')
    expect(rfc3339('2026-11-10T02:34:55.325+08:00')).toBe(rfc3339('2026-11-09T18:34:55Z'))
  })

  it('keeps limit readings and forecasts the end', () => {
    const h: LimitHistory = {}
    expect(recordLimit(h, 'claude/five_hour', 1_000_000, 10, 1_010_000)).toBe(true)
    expect(recordLimit(h, 'claude/five_hour', 1_000_060, 10, 1_010_003)).toBe(false)
    expect(recordLimit(h, 'claude/five_hour', 1_000_120, 12, 1_010_000)).toBe(true)
    const p = (at: number, pct: number, resets: number) => ({ at, pct, resets })
    expect(
      currentWindow([p(0, 80, 100), p(10, 90, 100), p(20, 5, 5000), p(30, 9, 5000), p(40, 15, 5004)], 5000).length,
    ).toBe(3)
    const now = 100 * H
    expect(forecast([], now, 60, now + 3 * H, 5 * H)).toBe(now + 80 * 60)
    expect(forecast([], now, 20, now + 3 * H, 5 * H)).toBeNull()
    expect(windowLength('five_hour', 'Session')).toBe(5 * H)
    expect(windowLength('weekly_model_fable', 'Weekly · Fable')).toBe(7 * 24 * H)
    expect(windowLength('unknown_primary', 'Primary limit')).toBeNull()
  })

  it('formats local days and time labels for today and other days', () => {
    vi.useFakeTimers()
    try {
      const base = Date.UTC(2026, 10, 10, 12, 0, 0)
      vi.setSystemTime(base)
      const utc = () => 0
      const utc8 = () => 8 * H
      const now = Math.floor(base / 1000)

      expect(civil(localDay(now, utc))).toEqual([2026, 11, 10])
      expect(civil(localDay(now + 10 * H, utc8))).toEqual([2026, 11, 11])
      expect(timeLabel(now + 2 * H + 5 * 60, utc)).toBe('14:05')
      expect(timeLabel(now + 2 * H + 5 * 60, utc8)).toBe('22:05')
      expect(timeLabel(now + 10 * H + 5 * 60, utc8)).toBe('11-11 06:05')
      expect(timeLabel(now - DAY + 3 * H + 9 * 60, utc)).toBe('11-09 15:09')
      expect(localOffset(now) % 60).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
