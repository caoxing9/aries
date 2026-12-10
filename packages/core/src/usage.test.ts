import { describe, expect, it } from 'vitest'
import {
  accountQuotaSummary,
  accountSummaryLeft,
  compactWindowParts,
  groupUsageByFamily,
  limitWindow,
  sortUsageWindows,
  usageOf,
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
    // Unscoped: 3p-5h is 0% (usedPct 100), so effective bottleneck is 0% even though 7d still has 36%.
    expect(accountQuotaSummary(agy, now)).toEqual({ h5: 0, d7: 36, d30: null, effective: 0 })
    expect(accountSummaryLeft(agy, now)).toBe(0)
    // Gemini model: 5h is 100%, 7d is 88% -> effective 88%.
    expect(accountQuotaSummary(agy, now, 'gemini-4-neon')).toEqual({ h5: 100, d7: 88, d30: null, effective: 88 })
    // Claude model: 5h is 0%, 7d is 36% -> effective 0%.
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
    // Substrings like `pro1` / `auto1` must not false-match `o1`/`o3`/`o4` 3P patterns.
    expect(windowMatchesModel('antigravity', agy.windows[0], 'custom-pro1')).toBe(true)
    expect(windowMatchesModel('antigravity', agy.windows[1], 'custom-pro1')).toBe(true)

    expect(limitWindow(agy, 5 * 3600, now, 'gemini-4-neon')?.pct).toBe(92)
    expect(limitWindow(agy, 5 * 3600, now, 'claude-opus-5-5')?.pct).toBe(10)
    // Without a model specified, picks the tightest (most used) group window.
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
    // Conservative weekly summary = min(56, 59) = 56
    expect(agy.summaryLeft).toBe(56)
    expect(agy.lowCount).toBe(1) // antigravity worst left = 8%
    expect(agy.exhaustedCount).toBe(1) // parker worst left = 0%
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
    // Opus sees the exhausted Opus weekly cap (100% used / 0% left).
    expect(limitWindow(claude, 7 * 86_400, now, 'claude-opus-4-6')?.pct).toBe(100)
    expect(accountQuotaSummary(claude, now, 'claude-opus-4-6')).toEqual({ h5: 80, d7: 0, d30: null, effective: 0 })
    // Sonnet is unaffected by Opus's cap AND unaffected by `weekly_surface_web` (10% used / 90% left).
    expect(limitWindow(claude, 7 * 86_400, now, 'claude-sonnet-4-6')?.pct).toBe(10)
    expect(accountQuotaSummary(claude, now, 'claude-sonnet-4-6')).toEqual({ h5: 80, d7: 90, d30: null, effective: 80 })
    // Unscoped summary still uses general weekly so Opus sub-cap does not skew general overview.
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
