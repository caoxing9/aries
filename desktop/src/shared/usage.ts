// Token and cost statistics from the agents' own session logs on this
// computer (Claude Code's and Codex's JSONL files), and the history of the
// plan limits the service reports, with a forecast of when one runs out:
// the NSH app's `src/usage/` (`mod.rs`, `parse.rs`, `price.rs`,
// `limits.rs`), as plain functions the main process (which reads the
// files) and the page (which shows the sums) share.
//
// A report travels as the NSH app's JSON (`Report::to_json`), so a phone
// asking this computer for its usage reads it as it reads the NSH app's.

export type Source = 'claude' | 'codex'

/** `input` is the uncached part of the prompt only; cache reads and writes are counted apart. */
export interface Tokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** One model response's usage, as a log records it. */
export interface Entry {
  /** Unix seconds. */
  at: number
  source: Source
  model: string
  tokens: Tokens
  /** What identifies the response across lines and files (`null`: counted as it is). */
  key: string | null
}

export interface Totals {
  tokens: Tokens
  /** USD at API list prices, of the tokens of priced models. */
  cost: number
  /** Tokens of models the price table does not know. */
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
  /** The local day (days since the epoch) the last column is. */
  lastDay: number
  files: number
}

export const rangeDays = (r: Range): number => (r === 'today' ? 1 : r === 'week' ? 7 : 30)

const zero = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
const empty = (): Totals => ({ tokens: zero(), cost: 0, unpriced: 0, responses: 0 })

export const tokensTotal = (t: Tokens): number => t.input + t.output + t.cacheRead + t.cacheWrite

/** The share of the prompt served from the cache; `null` with no prompt. */
export function cacheHitRate(t: Tokens): number | null {
  const prompt = t.input + t.cacheRead + t.cacheWrite
  return prompt > 0 ? t.cacheRead / prompt : null
}

// ---------------------------------------------------------------- prices

/** USD per million tokens. */
export interface Price {
  input: number
  output: number
  cacheWrite: number
  cacheRead: number
}

const p = (input: number, output: number, cacheWrite: number, cacheRead: number): Price => ({ input, output, cacheWrite, cacheRead })

/** Anthropic's and OpenAI's pricing pages as of 2026-11-11 (the NSH app's table). */
const TABLE: [string, Price][] = [
  ['claude-fable-5-2', p(8.0, 40.0, 10.0, 0.2)],
  ['claude-fable-5-1', p(10.0, 50.0, 12.5, 0.25)],
  ['claude-fable-5', p(10.0, 50.0, 12.5, 1.0)],
  ['claude-opus-5-5', p(4.0, 20.0, 5.0, 0.2)],
  ['claude-opus-5', p(5.0, 25.0, 6.25, 0.5)],
  ['claude-opus-4-8', p(5.0, 25.0, 6.25, 0.5)],
  ['claude-opus-4-7', p(5.0, 25.0, 6.25, 0.5)],
  ['claude-opus-4-6', p(5.0, 25.0, 6.25, 0.5)],
  ['claude-opus-4-5', p(5.0, 25.0, 6.25, 0.5)],
  ['claude-opus-4-1', p(15.0, 75.0, 18.75, 1.5)],
  ['claude-opus-4', p(15.0, 75.0, 18.75, 1.5)],
  ['claude-sonnet-5-5', p(2.0, 10.0, 2.5, 0.2)],
  ['claude-sonnet-5', p(2.0, 10.0, 2.5, 0.2)],
  ['claude-sonnet-4-6', p(3.0, 15.0, 3.75, 0.3)],
  ['claude-sonnet-4-5', p(3.0, 15.0, 3.75, 0.3)],
  ['claude-sonnet-4', p(3.0, 15.0, 3.75, 0.3)],
  ['claude-haiku-5-5', p(0.1, 0.5, 0.125, 0.01)],
  ['claude-haiku-4-5', p(1.0, 5.0, 1.25, 0.1)],
  ['gpt-6.1-sol', p(2.0, 10.0, 2.5, 0.1)],
  ['gpt-6-sol', p(2.0, 10.0, 2.5, 0.2)],
  ['gpt-5.6-sol', p(4.0, 20.0, 5.0, 0.4)],
  ['gpt-5', p(1.25, 10.0, 0.0, 0.125)],
  ['gpt-5-codex', p(1.25, 10.0, 0.0, 0.125)],
  ['gpt-5-mini', p(0.25, 2.0, 0.0, 0.025)],
]

/** The prices fetched from models.dev, by model id; empty until loaded. */
let live: Map<string, Price> | null = null

export function setLivePrices(prices: Map<string, Price> | null): void {
  live = prices
}

/** A model's id as the table and the list are keyed: no route prefix, no date suffix, lower case. */
export function priceKey(model: string): string {
  const id = (model.split('/').pop() ?? model).toLowerCase()
  const dash = id.lastIndexOf('-')
  if (dash > 0) {
    const date = id.slice(dash + 1)
    if (date.length === 8 && /^\d+$/.test(date)) return id.slice(0, dash)
  }
  return id
}

/** The price of `model`, matched whole: a newer model never takes an older one's price. */
export function priceOf(model: string): Price | null {
  const id = priceKey(model)
  const fetched = live?.get(id)
  if (fetched) return fetched
  return TABLE.find(([name]) => name === id)?.[1] ?? null
}

export function costOf(model: string, t: Tokens): number | null {
  const price = priceOf(model)
  if (!price) return null
  return (t.input * price.input + t.output * price.output + t.cacheWrite * price.cacheWrite + t.cacheRead * price.cacheRead) / 1e6
}

/** The prices in models.dev's list, by model id; a model many resell is priced as its maker sells it. */
export function parsePriceList(text: string): Map<string, Price> {
  const MAKERS = ['anthropic', 'openai', 'google', 'xai', 'deepseek', 'moonshotai', 'zhipuai', 'alibaba']
  const prices = new Map<string, Price>()
  let providers: unknown
  try {
    providers = JSON.parse(text)
  } catch {
    return prices
  }
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return prices
  const all = providers as Record<string, { models?: Record<string, { cost?: Record<string, unknown> }> }>
  const order = [...MAKERS.filter((m) => m in all), ...Object.keys(all).filter((k) => !MAKERS.includes(k))]
  for (const name of order) {
    const models = all[name]?.models
    if (!models || typeof models !== 'object') continue
    for (const [id, model] of Object.entries(models)) {
      const cost = (k: string) => (typeof model?.cost?.[k] === 'number' ? (model.cost[k] as number) : undefined)
      const input = cost('input')
      const output = cost('output')
      if (input === undefined || output === undefined) continue
      if (input <= 0 && output <= 0) continue
      const key = priceKey(id)
      if (!prices.has(key)) prices.set(key, { input, output, cacheWrite: cost('cache_write') ?? 0, cacheRead: cost('cache_read') ?? input })
    }
  }
  return prices
}

// ---------------------------------------------------------------- parsing

/** Unix seconds of an RFC 3339 time; `null` when it is not one. */
export function rfc3339(s: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?/.exec(s)
  if (!m) return null
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number)
  let t = Date.UTC(y, mo - 1, d, h, mi, sec) / 1000
  const zone = m[7]
  if (zone && zone !== 'Z') {
    const sign = zone[0] === '+' ? 1 : -1
    t -= sign * (Number(zone.slice(1, 3)) * 3600 + Number(zone.slice(4, 6)) * 60)
  }
  return t
}

const num = (v: unknown, k: string): number => {
  const x = (v as Record<string, unknown> | null)?.[k]
  return typeof x === 'number' && x >= 0 ? x : 0
}
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null)

/** A line of Claude Code's session log: an assistant message's usage. */
export function claudeLine(line: string): Entry | null {
  if (!line.includes('"assistant"') || !line.includes('"usage"')) return null
  let v: Record<string, unknown> | null
  try {
    v = obj(JSON.parse(line))
  } catch {
    return null
  }
  if (!v || v.type !== 'assistant') return null
  const msg = obj(v.message)
  const usage = obj(msg?.usage)
  const model = msg?.model
  if (!msg || !usage || typeof model !== 'string' || model.startsWith('<')) return null
  const tokens: Tokens = {
    input: num(usage, 'input_tokens'),
    output: num(usage, 'output_tokens'),
    cacheRead: num(usage, 'cache_read_input_tokens'),
    cacheWrite: num(usage, 'cache_creation_input_tokens'),
  }
  if (tokensTotal(tokens) === 0) return null
  const at = typeof v.timestamp === 'string' ? rfc3339(v.timestamp) : null
  if (at === null) return null
  const key = typeof msg.id === 'string' ? `claude\u0000${msg.id}\u0000${typeof v.requestId === 'string' ? v.requestId : ''}` : null
  return { at, source: 'claude', model, tokens, key }
}

/** What a Codex log said before: the model of the turn, the running total (repeats are not new). */
export interface CodexState {
  model: string | null
  lastTotal: number | null
}

export const codexState = (): CodexState => ({ model: null, lastTotal: null })

/** A line of a Codex session log: a turn's context (its model) or a token count. */
export function codexLine(state: CodexState, line: string): Entry | null {
  if (!line.includes('"token_count"') && !line.includes('"turn_context"')) return null
  let v: Record<string, unknown> | null
  try {
    v = obj(JSON.parse(line))
  } catch {
    return null
  }
  const payload = obj(v?.payload)
  if (!v || !payload) return null
  if (v.type === 'turn_context') {
    if (typeof payload.model === 'string') state.model = payload.model
    return null
  }
  if (v.type !== 'event_msg' || payload.type !== 'token_count') return null
  const info = obj(payload.info)
  if (!info) return null
  const totalUsage = obj(info.total_token_usage)
  const total = typeof totalUsage?.total_tokens === 'number' ? totalUsage.total_tokens : null
  if (total !== null && total === state.lastTotal) return null
  state.lastTotal = total
  const last = obj(info.last_token_usage)
  if (!last) return null
  const cached = num(last, 'cached_input_tokens')
  const written = num(last, 'cache_write_input_tokens')
  const tokens: Tokens = { input: Math.max(0, num(last, 'input_tokens') - cached - written), output: num(last, 'output_tokens'), cacheRead: cached, cacheWrite: written }
  if (tokensTotal(tokens) === 0) return null
  const stamp = typeof v.timestamp === 'string' ? v.timestamp : null
  const at = stamp ? rfc3339(stamp) : null
  if (at === null || !stamp) return null
  return { at, source: 'codex', model: state.model ?? 'unknown', tokens, key: `codex\u0000${stamp}\u0000${total ?? 0}` }
}

// ---------------------------------------------------------------- sums

/** Seconds east of UTC at `at`, this computer's time zone. */
export const localOffset = (at: number): number => -new Date(at * 1000).getTimezoneOffset() * 60

/** The local day of `at`: days since the epoch in local time. */
export const localDay = (at: number, offset: (at: number) => number = localOffset): number => Math.floor((at + offset(at)) / 86_400)

export const nowSecs = (): number => Math.floor(Date.now() / 1000)

function addTokens(a: Tokens, b: Tokens): void {
  a.input += b.input
  a.output += b.output
  a.cacheRead += b.cacheRead
  a.cacheWrite += b.cacheWrite
}

function addEntry(t: Totals, e: Entry): void {
  addTokens(t.tokens, e.tokens)
  t.responses += 1
  const c = costOf(e.model, e.tokens)
  if (c === null) t.unpriced += tokensTotal(e.tokens)
  else t.cost += c
}

/** Each response once: of a key's copies, the one with the most output. */
function dedupe(entries: Iterable<Entry>, keep: (e: Entry) => boolean): Entry[] {
  const keyed = new Map<string, Entry>()
  const loose: Entry[] = []
  for (const e of entries) {
    if (!keep(e)) continue
    if (e.key === null) loose.push(e)
    else {
      const slot = keyed.get(e.key)
      if (!slot || e.tokens.output > slot.tokens.output) keyed.set(e.key, e)
    }
  }
  return [...keyed.values(), ...loose]
}

/** (year, month, day) of days since the epoch. */
export function civil(days: number): [number, number, number] {
  const d = new Date(days * 86_400_000)
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]
}

/** What `entries` cost in the local calendar month of `now` (a space's monthly cap). */
export function monthCost(entries: Iterable<Entry>, now: number, offset: (at: number) => number = localOffset): number {
  const [year, month] = civil(localDay(now, offset))
  const kept = dedupe(entries, (e) => {
    const [y, m] = civil(localDay(e.at, offset))
    return y === year && m === month && e.at <= now + 86_400
  })
  return kept.reduce((sum, e) => sum + (costOf(e.model, e.tokens) ?? 0), 0)
}

/** The report over `entries` at `now`. */
export function aggregate(entries: Iterable<Entry>, now: number, offset: (at: number) => number = localOffset): Report {
  const today = localDay(now, offset)
  const first = today - 30 + 1
  const kept = dedupe(entries, (e) => e.at <= now + 86_400 && localDay(e.at, offset) >= first)
  kept.sort((a, b) => a.at - b.at || (a.key ?? '').localeCompare(b.key ?? ''))
  const stats = (range: Range): Stats => {
    const days = rangeDays(range)
    const from = today - days + 1
    const s: Stats = { totals: empty(), models: [], days: Array.from({ length: days }, empty) }
    const models = new Map<string, ModelRow>()
    for (const e of kept) {
      const day = localDay(e.at, offset)
      if (day < from || day > today) continue
      addEntry(s.totals, e)
      addEntry(s.days[day - from], e)
      const id = `${e.source}\u0000${e.model}`
      let row = models.get(id)
      if (!row) {
        row = { source: e.source, model: e.model, priced: priceOf(e.model) !== null, totals: empty() }
        models.set(id, row)
      }
      addEntry(row.totals, e)
    }
    s.models = [...models.values()].sort(
      (a, b) => b.totals.cost - a.totals.cost || tokensTotal(b.totals.tokens) - tokensTotal(a.totals.tokens) || a.model.localeCompare(b.model),
    )
    return s
  }
  return { today: stats('today'), week: stats('week'), month: stats('month'), lastDay: today, files: 0 }
}

// ---------------------------------------------------------------- the trip

const tokensJson = (t: Tokens) => [t.input, t.output, t.cacheRead, t.cacheWrite]
const totalsJson = (t: Totals) => ({ t: tokensJson(t.tokens), c: t.cost, u: t.unpriced, r: t.responses })
const statsJson = (s: Stats) => ({
  totals: totalsJson(s.totals),
  models: s.models.map((m) => ({ s: m.source, m: m.model, p: m.priced, t: totalsJson(m.totals) })),
  days: s.days.map(totalsJson),
})

/** A report as the NSH app sends it (`Report::to_json`). */
export function reportToJson(r: Report): Record<string, unknown> {
  return { today: statsJson(r.today), week: statsJson(r.week), month: statsJson(r.month), lastDay: r.lastDay, files: r.files }
}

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

// ---------------------------------------------------------------- words

/** A local day as `11-12`. */
export function dayLabel(day: number): string {
  const [, m, d] = civil(day)
  return `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

/** A moment in local time: `14:05` today, `11-12 14:05` otherwise. */
export function timeLabel(at: number, offset: (at: number) => number = localOffset): string {
  const local = at + offset(at)
  const secs = ((local % 86_400) + 86_400) % 86_400
  const hm = `${String(Math.floor(secs / 3600)).padStart(2, '0')}:${String(Math.floor((secs % 3600) / 60)).padStart(2, '0')}`
  const day = Math.floor(local / 86_400)
  return day === localDay(nowSecs(), offset) ? hm : `${dayLabel(day)} ${hm}`
}

/** A short count: 950, 12.3K, 4.56M, 1.2B. */
export function compact(n: number): string {
  if (n < 1_000) return String(Math.round(n))
  if (n < 1_000_000) return `${(n / 1e3).toFixed(1)}K`
  if (n < 1_000_000_000) return `${(n / 1e6).toFixed(2)}M`
  return `${(n / 1e9).toFixed(2)}B`
}

/** Dollars: cents under $100, whole dollars above. */
export function dollars(v: number): string {
  if (v >= 100) return `$${Math.round(v).toLocaleString('en-US')}`
  return `$${v.toFixed(2)}`
}

// ---------------------------------------------------------------- limits over time

/** A reading of a limit window: when, % used, when it resets. */
export interface Point {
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
  for (const [k, list] of Object.entries(h)) {
    const tail = list[list.length - 1]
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
  const s = `${id} ${label}`.toLowerCase()
  if (['five_hour', '5h', '5-hour', 'session'].some((w) => s.includes(w))) return 5 * 3600
  if (['week', 'seven_day', '7d'].some((w) => s.includes(w))) return 7 * 86_400
  if (s.includes('daily') || s.includes('day')) return 86_400
  return null
}

/** When the window runs out at the pace so far, if that is before it resets. */
export function forecast(points: Point[], now: number, pct: number, resets: number | null, length: number | null): number | null {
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
