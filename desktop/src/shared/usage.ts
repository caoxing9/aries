// Token and cost statistics from the agents' own session logs on this
// computer (Claude Code's and Codex's JSONL files), and the history of the
// plan limits the service reports, with a forecast of when one runs out,
// as plain functions the main process (which reads the
// files) and the page (which shows the sums) share.
//
// A report travels as JSON (`reportToJson`), which a phone asking this
// computer for its usage reads.

import {
  civil,
  dayLabel,
  type ModelRow,
  nowSecs,
  type Range,
  type Report,
  rfc3339,
  type Source,
  type Stats,
  type Tokens,
  tokensTotal,
  type Totals,
} from '@aries/core/usage'

export {
  cacheHitRate,
  civil,
  compact,
  currentWindow,
  dayLabel,
  dollars,
  forecast,
  type LimitHistory,
  type ModelRow,
  nowSecs,
  type Point,
  type Range,
  recordLimit,
  type Report,
  reportFromJson,
  rfc3339,
  type Source,
  type Stats,
  type Tokens,
  tokensTotal,
  type Totals,
  windowLength,
} from '@aries/core/usage'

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

export const rangeDays = (r: Range): number => (r === 'today' ? 1 : r === 'week' ? 7 : 30)

const zero = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
const empty = (): Totals => ({ tokens: zero(), cost: 0, unpriced: 0, responses: 0 })

// ---------------------------------------------------------------- prices

/** USD per million tokens. */
export interface Price {
  input: number
  output: number
  cacheWrite: number
  cacheRead: number
}

const p = (input: number, output: number, cacheWrite: number, cacheRead: number): Price => ({
  input,
  output,
  cacheWrite,
  cacheRead,
})

/** Anthropic's and OpenAI's pricing pages as of 2026-11-11. */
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
  return (
    (t.input * price.input +
      t.output * price.output +
      t.cacheWrite * price.cacheWrite +
      t.cacheRead * price.cacheRead) /
    1e6
  )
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
      if (!prices.has(key))
        prices.set(key, { input, output, cacheWrite: cost('cache_write') ?? 0, cacheRead: cost('cache_read') ?? input })
    }
  }
  return prices
}

// ---------------------------------------------------------------- parsing

const num = (v: unknown, k: string): number => {
  const x = (v as Record<string, unknown> | null)?.[k]
  return typeof x === 'number' && x >= 0 ? x : 0
}
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null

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
  const key =
    typeof msg.id === 'string'
      ? `claude\u0000${msg.id}\u0000${typeof v.requestId === 'string' ? v.requestId : ''}`
      : null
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
  const tokens: Tokens = {
    input: Math.max(0, num(last, 'input_tokens') - cached - written),
    output: num(last, 'output_tokens'),
    cacheRead: cached,
    cacheWrite: written,
  }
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
export const localDay = (at: number, offset: (at: number) => number = localOffset): number =>
  Math.floor((at + offset(at)) / 86_400)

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
      (a, b) =>
        b.totals.cost - a.totals.cost ||
        tokensTotal(b.totals.tokens) - tokensTotal(a.totals.tokens) ||
        a.model.localeCompare(b.model),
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

/** A report as it travels to a phone. */
export function reportToJson(r: Report): Record<string, unknown> {
  return {
    today: statsJson(r.today),
    week: statsJson(r.week),
    month: statsJson(r.month),
    lastDay: r.lastDay,
    files: r.files,
  }
}

// ---------------------------------------------------------------- words

/** A moment in local time: `14:05` today, `11-12 14:05` otherwise. */
export function timeLabel(at: number, offset: (at: number) => number = localOffset): string {
  const local = at + offset(at)
  const secs = ((local % 86_400) + 86_400) % 86_400
  const hm = `${String(Math.floor(secs / 3600)).padStart(2, '0')}:${String(Math.floor((secs % 3600) / 60)).padStart(2, '0')}`
  const day = Math.floor(local / 86_400)
  return day === localDay(nowSecs(), offset) ? hm : `${dayLabel(day)} ${hm}`
}
