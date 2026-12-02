// The usage statistics: parsing the session logs, prices, the plan limits' history and forecast.
import { describe, expect, it } from 'vitest'
import {
  aggregate,
  cacheHitRate,
  civil,
  claudeLine,
  codexLine,
  codexState,
  compact,
  costOf,
  currentWindow,
  dayLabel,
  dollars,
  type Entry,
  forecast,
  type LimitHistory,
  localDay,
  monthCost,
  parsePriceList,
  priceOf,
  recordLimit,
  reportFromJson,
  reportToJson,
  rfc3339,
  windowLength,
} from './usage'

const DAY = 86_400
const H = 3600
const entry = (at: number, model: string, output: number, key: string | null): Entry => ({
  at,
  source: 'claude',
  model,
  tokens: { input: 10, output, cacheRead: 90, cacheWrite: 0 },
  key,
})

describe('usage', () => {
  it('splits ranges by local day and counts a response once', () => {
    const now = 100 * DAY + 12 * H
    const utc8 = () => 8 * H
    const r = aggregate(
      [
        entry(now - 60, 'claude-opus-5-5', 5, '1'),
        entry(now - 59, 'claude-opus-5-5', 50, '1'),
        entry(99 * DAY + 18 * H, 'claude-opus-5-5', 100, null),
        entry(now - 3 * DAY, 'mystery-model', 7, null),
        entry(now - 40 * DAY, 'claude-opus-5-5', 1, null),
      ],
      now,
      utc8,
    )
    expect(r.today.totals.responses).toBe(2)
    expect(r.today.totals.tokens.output).toBe(150)
    expect(r.week.totals.responses).toBe(3)
    expect(r.month.totals.responses).toBe(3)
    expect(r.week.days.length).toBe(7)
    expect(r.week.days[6].tokens.output).toBe(150)
    expect(r.week.days[3].tokens.output).toBe(7)
    expect(r.week.totals.unpriced).toBe(107)
    expect(r.week.totals.cost).toBeGreaterThan(0)
    expect(r.week.models[0].model).toBe('claude-opus-5-5')
    expect(r.week.models[1].priced).toBe(false)
    // The trip to a phone, as JSON.
    expect(reportFromJson(JSON.parse(JSON.stringify(reportToJson(r))))).toEqual(r)
  })

  it('counts this calendar month once for a space', () => {
    const utc = () => 0
    const now = 1_794_830_400
    const tokens = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }
    const e = (at: number, key: string | null): Entry => ({
      at,
      source: 'claude',
      model: 'claude-opus-5-5',
      tokens,
      key,
    })
    const one = costOf('claude-opus-5-5', tokens) ?? 0
    expect(civil(localDay(now, utc))).toEqual([2026, 11, 16])
    expect(
      monthCost([e(now - DAY, '1'), e(now - DAY, '1'), e(now - 20 * DAY, null), e(now - 2 * DAY, null)], now, utc),
    ).toBeCloseTo(2 * one)
  })

  it('reads the logs of both agents', () => {
    const line = (id: string, out: number, req = 'r') =>
      JSON.stringify({
        type: 'assistant',
        requestId: req,
        timestamp: '2026-11-10T02:00:00Z',
        message: { model: 'claude-opus-5-5', id, usage: { input_tokens: 1, output_tokens: out } },
      })
    expect(claudeLine(line('a', 5))?.tokens.output).toBe(5)
    expect(claudeLine(line('a', 5))?.key).toBe(claudeLine(line('a', 9))?.key)
    expect(
      claudeLine(
        '{"type":"assistant","message":{"model":"<synthetic>","usage":{"input_tokens":1}},"timestamp":"2026-11-10T02:00:00Z"}',
      ),
    ).toBeNull()
    expect(claudeLine('not json at all, "assistant" "usage"')).toBeNull()
    const state = codexState()
    expect(codexLine(state, JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5-codex' } }))).toBeNull()
    const count = (total: number) =>
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-11-10T02:00:00Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: total },
            last_token_usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 7 },
          },
        },
      })
    const e = codexLine(state, count(107))
    expect(e?.model).toBe('gpt-5-codex')
    expect(e?.tokens).toEqual({ input: 20, output: 7, cacheRead: 80, cacheWrite: 0 })
    expect(codexLine(state, count(107))).toBeNull()
    expect(rfc3339('2026-11-10T02:34:55.325+08:00')).toBe(rfc3339('2026-11-09T18:34:55Z'))
  })

  it('prices whole ids, the list as its maker sells', () => {
    expect(priceOf('claude-opus-5-5')?.input).toBe(4)
    expect(priceOf('claude-sonnet-4-5-20250929')?.input).toBe(3)
    expect(priceOf('anthropic/claude-haiku-4-5')?.output).toBe(5)
    expect(priceOf('claude-fable-5-3')).toBeNull()
    const list = parsePriceList(
      JSON.stringify({
        reseller: { models: { 'claude-new-9': { cost: { input: 99, output: 99 } } } },
        anthropic: {
          models: {
            'claude-new-9': { cost: { input: 8, output: 40, cache_read: 0.2, cache_write: 10 } },
            'free-one': { cost: { input: 0, output: 0 } },
          },
        },
      }),
    )
    expect(list.get('claude-new-9')).toEqual({ input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 })
    expect(list.has('free-one')).toBe(false)
  })

  it('says numbers short', () => {
    expect(compact(950)).toBe('950')
    expect(compact(12_345)).toBe('12.3K')
    expect(compact(4_560_000)).toBe('4.56M')
    expect(dollars(3.456)).toBe('$3.46')
    expect(dollars(12_345.6)).toBe('$12,346')
    expect(cacheHitRate({ input: 10, output: 5, cacheRead: 80, cacheWrite: 10 })).toBe(0.8)
    expect(civil(0)).toEqual([1970, 1, 1])
    expect(dayLabel(Math.floor(1_794_035_289 / DAY))).toBe('11-07')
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
})
