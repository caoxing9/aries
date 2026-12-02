// What the computer's session logs add up to (tokens, cache, an API-price
// estimate, by model and by day), as the computer sends it
// (`desktop/src/shared/usage.ts`'s `reportToJson`), and
// the plan limits the service reports; read leniently, and the words they
// are shown in.

type Json = Record<string, unknown>

export type Source = 'claude' | 'codex'

/** `input` is the uncached part of the prompt only. */
export interface Tokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface Totals {
  tokens: Tokens
  /** USD at API list prices, of the priced models' tokens. */
  cost: number
  /** Tokens of models without a known price. */
  unpriced: number
  responses: number
}

export interface ModelRow {
  source: Source
  model: string
  priced: boolean
  totals: Totals
}

export interface Stats {
  totals: Totals
  /** The costliest first. */
  models: ModelRow[]
  /** Oldest first, every day of the range. */
  days: Totals[]
}

export type Range = 'today' | 'week' | 'month'

export interface Report {
  today: Stats
  week: Stats
  month: Stats
  /** The computer's local day (days since the epoch) the last column is. */
  lastDay: number
  files: number
}

const obj = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null)

function tokensFrom(v: unknown): Tokens | null {
  if (!Array.isArray(v) || v.length < 4 || !v.slice(0, 4).every((x) => typeof x === 'number')) return null
  return { input: v[0], output: v[1], cacheRead: v[2], cacheWrite: v[3] }
}

function totalsFrom(v: unknown): Totals | null {
  const o = obj(v)
  const tokens = tokensFrom(o?.t)
  if (!o || !tokens || typeof o.c !== 'number' || typeof o.u !== 'number' || typeof o.r !== 'number') return null
  return { tokens, cost: o.c, unpriced: o.u, responses: o.r }
}

function statsFrom(v: unknown): Stats | null {
  const o = obj(v)
  const totals = totalsFrom(o?.totals)
  if (!o || !totals || !Array.isArray(o.models) || !Array.isArray(o.days)) return null
  const models = o.models.flatMap((m): ModelRow[] => {
    const r = obj(m)
    const t = totalsFrom(r?.t)
    if (!r || !t || typeof r.m !== 'string') return []
    return [{ source: r.s === 'claude' ? 'claude' : 'codex', model: r.m, priced: r.p === true, totals: t }]
  })
  const days = o.days.map(totalsFrom).filter((d): d is Totals => d !== null)
  return { totals, models, days }
}

export function reportFromJson(v: unknown): Report | null {
  const o = obj(v)
  if (!o) return null
  const today = statsFrom(o.today)
  const week = statsFrom(o.week)
  const month = statsFrom(o.month)
  if (!today || !week || !month || typeof o.lastDay !== 'number') return null
  return { today, week, month, lastDay: o.lastDay, files: typeof o.files === 'number' ? o.files : 0 }
}

export const tokensTotal = (t: Tokens): number => t.input + t.output + t.cacheRead + t.cacheWrite

/** The share of the prompt served from the cache; `null` with no prompt. */
export function cacheHitRate(t: Tokens): number | null {
  const prompt = t.input + t.cacheRead + t.cacheWrite
  return prompt > 0 ? t.cacheRead / prompt : null
}

export const hitRate = (t: Tokens): string => {
  const r = cacheHitRate(t)
  return r === null ? '—' : `${Math.round(r * 100)}%`
}

// ---------------------------------------------------------------------------
// Plan limits (`provider.usage.list.request`)

export interface UsageWindow {
  id: string
  label: string
  /** Used, in percent; none when not reported. */
  used?: number
  resetsAt?: string
}

export interface ProviderUsage {
  id: string
  name: string
  plan?: string
  error?: string
  windows: UsageWindow[]
}

const s = (v: unknown, key: string): string | undefined => {
  const x = obj(v)?.[key]
  return typeof x === 'string' ? x : undefined
}
const n = (v: unknown, key: string): number | undefined => {
  const x = obj(v)?.[key]
  return typeof x === 'number' && Number.isFinite(x) ? x : undefined
}
const list = (v: unknown, key: string): unknown[] => {
  const x = obj(v)?.[key]
  return Array.isArray(x) ? x : []
}
const filled = (x: string | undefined): string | undefined => (x && x.trim() ? x : undefined)

export function usageOf(payload: unknown): ProviderUsage[] {
  return list(payload, 'providers').flatMap((p): ProviderUsage[] => {
    const name = filled(s(p, 'displayName')) ?? s(p, 'providerId')
    if (!name) return []
    return [
      {
        id: s(p, 'providerId') ?? name,
        name,
        plan: filled(s(p, 'planLabel')),
        error: filled(s(p, 'error')),
        windows: list(p, 'windows').flatMap((w): UsageWindow[] => {
          const label = s(w, 'label')
          if (!label) return []
          const remaining = n(w, 'remainingPct')
          const used = n(w, 'usedPct') ?? (remaining !== undefined ? 100 - remaining : undefined)
          return [{ id: s(w, 'id') ?? label, label, used, resetsAt: filled(s(w, 'resetsAt')) }]
        }),
      },
    ]
  })
}

// Reset credits (`provider.credits.list.request`)

export interface ResetOption {
  creditId?: string
  kind: string
  label: string
  description?: string
  count: number
  expiresAt?: string
}

export interface ResetCredits {
  provider: string
  available: number
  options: ResetOption[]
  error?: string
}

export function creditsOf(payload: unknown): ResetCredits[] {
  return list(payload, 'providers').flatMap((p): ResetCredits[] => {
    const provider = s(p, 'provider')
    if (!provider) return []
    return [
      {
        provider,
        available: n(p, 'available') ?? 0,
        error: s(p, 'error'),
        options: list(p, 'options').flatMap((o): ResetOption[] => {
          const label = s(o, 'label')
          if (!label) return []
          return [
            {
              creditId: s(o, 'creditId'),
              kind: s(o, 'kind') ?? '',
              label,
              description: s(o, 'description'),
              count: n(o, 'count') ?? 0,
              expiresAt: s(o, 'expiresAt'),
            },
          ]
        }),
      },
    ]
  })
}

// ---------------------------------------------------------------------------
// Limits over time: a reading of each window kept, for the trend and when it runs out at this pace

export interface Point {
  /** Unix seconds. */
  at: number
  pct: number
  resets: number | null
}

/** By window: `provider/window id`. */
export type LimitHistory = Record<string, Point[]>

const KEEP_SECS = 30 * 86_400
const MAX_POINTS = 400
const MAX_WINDOWS = 64
const SAME_READING_GAP = 15 * 60
const RESET_SLACK = 10 * 60

export const nowSecs = (): number => Math.floor(Date.now() / 1000)

/** Unix seconds of an RFC 3339 time; `null` when it is not one. */
export function rfc3339(at: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?/.exec(at)
  if (!m) return null
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number)
  let secs = Date.UTC(y, mo - 1, d, h, mi, sec) / 1000
  const zone = m[7]
  if (zone && zone !== 'Z') {
    const sign = zone[0] === '+' ? 1 : -1
    secs -= sign * (Number(zone.slice(1, 3)) * 3600 + Number(zone.slice(4, 6)) * 60)
  }
  return secs
}

function sameWindow(a: number | null, b: number | null): boolean {
  if (a !== null && b !== null) return Math.abs(a - b) <= RESET_SLACK
  return a === null && b === null
}

/** Adds a reading of window `key`; false when it added nothing (the same reading again soon after). */
export function recordLimit(h: LimitHistory, key: string, at: number, pct: number, resets: number | null): boolean {
  const points = (h[key] ??= [])
  const last = points[points.length - 1]
  if (last && last.pct === pct && sameWindow(last.resets, resets) && at - last.at < SAME_READING_GAP) return false
  points.push({ at, pct, resets })
  h[key] = points.filter((p) => at - p.at <= KEEP_SECS).slice(-MAX_POINTS)
  for (const [k, l] of Object.entries(h)) {
    const tail = l[l.length - 1]
    if (!tail || at - tail.at > KEEP_SECS) delete h[k]
  }
  const keys = Object.keys(h)
  if (keys.length > MAX_WINDOWS) {
    keys
      .sort((a, b) => (h[a].at(-1)?.at ?? 0) - (h[b].at(-1)?.at ?? 0))
      .slice(0, keys.length - MAX_WINDOWS)
      .forEach((k) => delete h[k])
  }
  return true
}

/** The trailing points of the window that resets at `resets`: since the reset time last changed or the use last fell. */
export function currentWindow(points: Point[], resets: number | null): Point[] {
  let start = points.length
  while (start > 0) {
    const p = points[start - 1]
    if (!sameWindow(p.resets, resets)) break
    if (start < points.length && points[start].pct < p.pct) break
    start -= 1
  }
  return points.slice(start)
}

/** How long a window lasts, when its id or label says. */
export function windowLength(id: string, label: string): number | null {
  const w = `${id} ${label}`.toLowerCase()
  if (['five_hour', '5h', '5-hour', 'session'].some((x) => w.includes(x))) return 5 * 3600
  if (['week', 'seven_day', '7d'].some((x) => w.includes(x))) return 7 * 86_400
  if (w.includes('daily') || w.includes('day')) return 86_400
  return null
}

/** When the window runs out at the pace so far, if that is before it resets. */
export function forecast(
  points: Point[],
  now: number,
  pct: number,
  resets: number | null,
  length: number | null,
): number | null {
  if (resets === null || pct >= 100 || pct <= 0 || resets <= now) return null
  let rate: number | null = null
  if (length !== null) {
    const elapsed = now - (resets - length)
    if (elapsed >= 60) rate = pct / elapsed
  }
  if (rate === null) {
    const first = points[0]
    const last = points[points.length - 1]
    if (first && last) {
      const span = last.at - first.at
      const rise = last.pct - first.pct
      if (span >= 600 && rise > 0) rate = rise / span
    }
  }
  if (rate === null) return null
  const out = now + Math.ceil((100 - pct) / rate)
  return out < resets ? out : null
}

// ---------------------------------------------------------------------------
// Words

/** (year, month, day) of days since the epoch. */
function civil(days: number): [number, number, number] {
  const d = new Date(days * 86_400_000)
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]
}

/** A day (days since the epoch) as `11-12`. */
export function dayLabel(day: number): string {
  const [, m, d] = civil(day)
  return `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

/** A moment in this phone's time: `14:05` today, `11-12 14:05` otherwise. */
export function timeLabel(at: number): string {
  const when = new Date(at * 1000)
  const now = new Date()
  const hm = `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
  if (when.toDateString() === now.toDateString()) return hm
  return `${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')} ${hm}`
}

/** A short count: 950, 12.3K, 4.56M, 1.2B. */
export function compact(v: number): string {
  if (v < 1_000) return String(Math.round(v))
  if (v < 1_000_000) return `${(v / 1e3).toFixed(1)}K`
  if (v < 1_000_000_000) return `${(v / 1e6).toFixed(2)}M`
  return `${(v / 1e9).toFixed(2)}B`
}

/** Dollars: cents under $100, whole dollars above. */
export function dollars(v: number): string {
  if (v >= 100) return `$${Math.round(v).toLocaleString('en-US')}`
  return `$${v.toFixed(2)}`
}
