import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { access, mkdir, open, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  civil,
  claudeLine,
  type CodexState,
  codexLine,
  codexState,
  costOf,
  type Entry,
  localDay,
  localOffset,
  type ModelRow,
  nowSecs,
  parsePriceList,
  type Price,
  priceOf,
  type Range,
  rangeDays,
  type Report,
  reportToJson,
  setLivePrices,
  type Source,
  type Stats,
  type Tokens,
  tokensTotal,
  type Totals,
} from '../shared/usage'
import { dataPath, readJson, readJsonAsync } from './bridge/files'

const LOOK_BACK = 31 * 86_400
const COLD_SECS = 600
const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i

export interface UsageBucket {
  day: number
  source: Source
  model: string
  tokens: Tokens
  responses: number
}

export interface FileState {
  size: number
  modified: number
  consumed: number
  codex: CodexState
  buckets: Map<string, UsageBucket>
  pending: Map<string, Entry>
  suppressed: Map<string, Entry>
}

export interface SeenKey {
  day: number
  output: number
  owner?: FileState
}

export type SeenKeys = Map<string, SeenKey>

const cache = new Map<string, FileState>()
const seenKeys: SeenKeys = new Map()

export const createSeenKeys = (): SeenKeys => new Map()

export function resetUsageCaches(): void {
  cache.clear()
  seenKeys.clear()
  measured.clear()
  agentSessionCache.clear()
}

export function pruneSeenKeys(seen: SeenKeys, now: number, offset: (at: number) => number = localOffset): void {
  const firstDay = localDay(now, offset) - 30
  for (const [key, entry] of seen) {
    if (entry.day < firstDay) seen.delete(key)
  }
}

export function dropSeenForStates(seen: SeenKeys, dropped: Set<FileState>): void {
  if (dropped.size === 0) return
  for (const [key, entry] of seen) {
    if (entry.owner && dropped.has(entry.owner)) seen.delete(key)
  }
}

const zeroTokens = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
const emptyTotals = (): Totals => ({ tokens: zeroTokens(), cost: 0, unpriced: 0, responses: 0 })

function addTokens(a: Tokens, b: Tokens): void {
  a.input += b.input
  a.output += b.output
  a.cacheRead += b.cacheRead
  a.cacheWrite += b.cacheWrite
}

function addToBucket(
  buckets: Map<string, UsageBucket>,
  day: number,
  source: Source,
  model: string,
  tokens: Tokens,
  responses: number,
): void {
  const id = `${day}\u0000${source}\u0000${model}`
  let bucket = buckets.get(id)
  if (!bucket) {
    bucket = { day, source, model, tokens: zeroTokens(), responses: 0 }
    buckets.set(id, bucket)
  }
  addTokens(bucket.tokens, tokens)
  bucket.responses += responses
}

function addBucketToTotals(t: Totals, model: string, tokens: Tokens, responses: number): void {
  addTokens(t.tokens, tokens)
  t.responses += responses
  const c = costOf(model, tokens)
  if (c === null) t.unpriced += tokensTotal(tokens)
  else t.cost += c
}

export function createFileState(): FileState {
  return {
    size: 0,
    modified: 0,
    consumed: 0,
    codex: codexState(),
    buckets: new Map(),
    pending: new Map(),
    suppressed: new Map(),
  }
}

function keepHigherOutput(map: Map<string, Entry>, key: string, entry: Entry): void {
  const slot = map.get(key)
  if (!slot || entry.tokens.output > slot.tokens.output) map.set(key, entry)
}

export function ingestEntry(
  state: FileState,
  entry: Entry,
  oldest: number,
  now: number,
  offset: (at: number) => number = localOffset,
  seen?: SeenKeys,
): void {
  if (entry.at < oldest || entry.at > now + 86_400) return
  if (entry.key === null) {
    addToBucket(state.buckets, localDay(entry.at, offset), entry.source, entry.model, entry.tokens, 1)
    return
  }
  const prev = seen?.get(entry.key)
  if (prev) {
    if (prev.owner === state) {
      const delta = entry.tokens.output - prev.output
      if (delta > 0) {
        addToBucket(
          state.buckets,
          prev.day,
          entry.source,
          entry.model,
          { input: 0, output: delta, cacheRead: 0, cacheWrite: 0 },
          0,
        )
        prev.output = entry.tokens.output
      }
    } else {
      keepHigherOutput(state.suppressed, entry.key, entry)
    }
    return
  }
  keepHigherOutput(state.pending, entry.key, entry)
}

export function compactState(
  state: FileState,
  now: number,
  oldest: number,
  offset: (at: number) => number = localOffset,
  seen?: SeenKeys,
): void {
  const firstDay = localDay(now, offset) - 30
  for (const [id, bucket] of state.buckets) {
    if (bucket.day < firstDay) state.buckets.delete(id)
  }
  const isCold = state.modified > 0 && now * 1000 - state.modified > COLD_SECS * 1000
  const cutoff = now - COLD_SECS
  for (const [key, entry] of state.suppressed) {
    const day = localDay(entry.at, offset)
    if (entry.at < oldest || day < firstDay) {
      state.suppressed.delete(key)
      continue
    }
    const prev = seen?.get(key)
    if (!prev) {
      state.suppressed.delete(key)
      if (isCold || entry.at < cutoff) {
        addToBucket(state.buckets, day, entry.source, entry.model, entry.tokens, 1)
        seen?.set(key, { day, output: entry.tokens.output, owner: state })
      } else {
        keepHigherOutput(state.pending, key, entry)
      }
    } else if (prev.owner === state) {
      state.suppressed.delete(key)
      const delta = entry.tokens.output - prev.output
      if (delta > 0) {
        addToBucket(
          state.buckets,
          prev.day,
          entry.source,
          entry.model,
          { input: 0, output: delta, cacheRead: 0, cacheWrite: 0 },
          0,
        )
        prev.output = entry.tokens.output
      }
    }
  }
  for (const [key, entry] of state.pending) {
    if (entry.at < oldest) {
      state.pending.delete(key)
      continue
    }
    if (isCold || entry.at < cutoff) {
      const day = localDay(entry.at, offset)
      state.pending.delete(key)
      if (day < firstDay) continue
      const prev = seen?.get(key)
      if (prev) {
        if (prev.owner === state) {
          const delta = entry.tokens.output - prev.output
          if (delta > 0) {
            addToBucket(
              state.buckets,
              prev.day,
              entry.source,
              entry.model,
              { input: 0, output: delta, cacheRead: 0, cacheWrite: 0 },
              0,
            )
            prev.output = entry.tokens.output
          }
        } else {
          keepHigherOutput(state.suppressed, key, entry)
        }
      } else {
        addToBucket(state.buckets, day, entry.source, entry.model, entry.tokens, 1)
        seen?.set(key, { day, output: entry.tokens.output, owner: state })
      }
    }
  }
}

function dedupeDeferred(states: Iterable<FileState>, keep: (e: Entry) => boolean): Entry[] {
  const keyed = new Map<string, Entry>()
  const consider = (e: Entry) => {
    if (!keep(e)) return
    const k = e.key!
    const slot = keyed.get(k)
    if (!slot || e.tokens.output > slot.tokens.output) keyed.set(k, e)
  }
  for (const state of states) {
    for (const e of state.pending.values()) consider(e)
    for (const e of state.suppressed.values()) consider(e)
  }
  return [...keyed.values()]
}

function ownedInStates(seen: SeenKeys | undefined, stateSet: Set<FileState>, key: string | null): SeenKey | undefined {
  if (key === null || !seen) return undefined
  const prev = seen.get(key)
  if (!prev) return undefined
  return prev.owner === undefined || stateSet.has(prev.owner) ? prev : undefined
}

export function aggregateStates(
  states: Iterable<FileState>,
  now: number,
  offset: (at: number) => number = localOffset,
  seen?: SeenKeys,
): Report {
  const list = [...states]
  const stateSet = new Set(list)
  const today = localDay(now, offset)
  const first = today - 30 + 1
  const deferred = dedupeDeferred(list, (e) => {
    if (e.at > now + 86_400) return false
    const prev = ownedInStates(seen, stateSet, e.key)
    return (prev ? prev.day : localDay(e.at, offset)) >= first
  })

  const stats = (range: Range): Stats => {
    const days = rangeDays(range)
    const from = today - days + 1
    const s: Stats = { totals: emptyTotals(), models: [], days: Array.from({ length: days }, emptyTotals) }
    const models = new Map<string, ModelRow>()
    const apply = (day: number, source: Source, model: string, tokens: Tokens, responses: number) => {
      if (day < from || day > today) return
      addBucketToTotals(s.totals, model, tokens, responses)
      addBucketToTotals(s.days[day - from], model, tokens, responses)
      const id = `${source}\u0000${model}`
      let row = models.get(id)
      if (!row) {
        row = { source, model, priced: priceOf(model) !== null, totals: emptyTotals() }
        models.set(id, row)
      }
      addBucketToTotals(row.totals, model, tokens, responses)
    }
    for (const state of list) {
      for (const b of state.buckets.values()) apply(b.day, b.source, b.model, b.tokens, b.responses)
    }
    for (const e of deferred) {
      const prev = ownedInStates(seen, stateSet, e.key)
      if (!prev) {
        apply(localDay(e.at, offset), e.source, e.model, e.tokens, 1)
        continue
      }
      const delta = e.tokens.output - prev.output
      if (delta > 0) {
        apply(prev.day, e.source, e.model, { input: 0, output: delta, cacheRead: 0, cacheWrite: 0 }, 0)
      }
    }
    s.models = [...models.values()].sort(
      (a, b) =>
        b.totals.cost - a.totals.cost ||
        tokensTotal(b.totals.tokens) - tokensTotal(a.totals.tokens) ||
        a.model.localeCompare(b.model),
    )
    return s
  }

  return { today: stats('today'), week: stats('week'), month: stats('month'), lastDay: today, files: list.length }
}

export function monthCostStates(
  states: Iterable<FileState>,
  now: number,
  offset: (at: number) => number = localOffset,
  seen?: SeenKeys,
): number {
  const list = [...states]
  const stateSet = new Set(list)
  const [year, month] = civil(localDay(now, offset))
  const today = localDay(now, offset)
  let total = 0
  for (const state of list) {
    for (const b of state.buckets.values()) {
      if (b.day > today + 1) continue
      const [y, m] = civil(b.day)
      if (y === year && m === month) total += costOf(b.model, b.tokens) ?? 0
    }
  }
  const deferred = dedupeDeferred(list, (e) => {
    if (e.at > now + 86_400) return false
    const prev = ownedInStates(seen, stateSet, e.key)
    const [y, m] = civil(prev ? prev.day : localDay(e.at, offset))
    return y === year && m === month
  })
  for (const e of deferred) {
    const prev = ownedInStates(seen, stateSet, e.key)
    if (!prev) {
      total += costOf(e.model, e.tokens) ?? 0
      continue
    }
    const delta = e.tokens.output - prev.output
    if (delta > 0) {
      total += costOf(e.model, { input: 0, output: delta, cacheRead: 0, cacheWrite: 0 }) ?? 0
    }
  }
  return total
}

function roots(): [Source, string][] {
  const home = homedir()
  const out: [Source, string][] = []
  const claude = process.env.CLAUDE_CONFIG_DIR?.trim()
  if (claude) out.push(...claude.split(',').map((d): [Source, string] => ['claude', join(d.trim(), 'projects')]))
  else out.push(['claude', join(home, '.config/claude/projects')], ['claude', join(home, '.claude/projects')])
  const codex = process.env.CODEX_HOME?.trim() || join(home, '.codex')
  out.push(['codex', join(codex, 'sessions')], ['codex', join(codex, 'archived_sessions')])
  return out
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function walk(
  dir: string,
  source: Source,
  since: number,
  depth: number,
  out: [string, Source, number, number][],
): Promise<void> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (depth < 8) await walk(path, source, since, depth + 1, out)
    } else if (entry.name.endsWith('.jsonl')) {
      let meta
      try {
        meta = await stat(path)
      } catch {
        continue
      }
      if (meta.isFile() && meta.mtimeMs / 1000 >= since) out.push([path, source, meta.size, meta.mtimeMs])
    }
  }
}

const CHUNK = 8 << 20
const LONGEST_LINE = 64 << 20
const MIN_BUF = 4096

let scratch: Buffer | null = null
let scratchBusy = false

function borrowBuffer(size: number): { buf: Buffer; release: () => void } {
  if (!scratchBusy) {
    scratchBusy = true
    if (!scratch || scratch.length < size) scratch = Buffer.allocUnsafe(size)
    return {
      buf: scratch.subarray(0, size),
      release: () => {
        scratchBusy = false
      },
    }
  }
  return { buf: Buffer.allocUnsafe(size), release: () => {} }
}

export async function readLines(
  path: string,
  from: number,
  to: number,
  line: (text: string) => void,
  chunk = CHUNK,
  longest = LONGEST_LINE,
): Promise<number> {
  if (to <= from) return from
  const bufSize = Math.min(chunk, Math.max(MIN_BUF, to - from))
  const handle = await open(path, 'r')
  const { buf, release } = borrowBuffer(bufSize)
  let consumed = from
  try {
    let carryParts: Buffer[] = []
    let carryBytes = 0
    let skipping = false
    let at = from
    while (at < to) {
      const { bytesRead } = await handle.read(buf, 0, Math.min(bufSize, to - at), at)
      if (bytesRead <= 0) break
      const base = at
      at += bytesRead
      const part = buf.subarray(0, bytesRead)
      let start = 0
      if (skipping) {
        const nl = part.indexOf(10)
        if (nl < 0) continue
        start = nl + 1
        skipping = false
        consumed = base + start
      }
      const end = part.lastIndexOf(10)
      if (end < start) {
        const tail = part.subarray(start)
        carryBytes += tail.length
        if (carryBytes > longest) {
          carryParts = []
          carryBytes = 0
          skipping = true
        } else {
          carryParts.push(Buffer.from(tail))
        }
        continue
      }
      let text: string
      const body = part.subarray(start, end + 1)
      if (carryParts.length === 0) {
        text = body.toString('utf8')
      } else {
        carryParts.push(body)
        text = Buffer.concat(carryParts, carryBytes + body.length).toString('utf8')
        carryParts = []
        carryBytes = 0
      }
      if (end + 1 < part.length) {
        const rem = part.subarray(end + 1)
        carryParts = [Buffer.from(rem)]
        carryBytes = rem.length
      }
      consumed = base + end + 1
      for (const l of text.split('\n')) if (l && l.length <= longest) line(l)
    }
  } finally {
    release()
    await handle.close()
  }
  return consumed
}

async function readNew(path: string, source: Source, state: FileState, oldest: number, now: number): Promise<void> {
  if (state.size <= state.consumed) return
  state.consumed = await readLines(path, state.consumed, state.size, (line) => {
    const entry = source === 'claude' ? claudeLine(line) : codexLine(state.codex, line)
    if (entry) ingestEntry(state, entry, oldest, now, localOffset, seenKeys)
  })
}

let scanning: Promise<void> | null = null

async function scanLogs(): Promise<void> {
  if (scanning) return scanning
  scanning = (async () => {
    await refreshPrices()
    const now = nowSecs()
    const since = now - LOOK_BACK
    pruneSeenKeys(seenKeys, now)
    const files: [string, Source, number, number][] = []
    const seen = new Set<string>()
    for (const [source, root] of roots()) {
      if (!(await pathExists(root))) continue
      const real = await realpath(root).catch(() => root)
      if (seen.has(real)) continue
      seen.add(real)
      await walk(root, source, since, 0, files)
    }
    const present = new Set(files.map(([path]) => path))
    const dropped = new Set<FileState>()
    for (const [path, state] of cache) {
      if (!present.has(path)) {
        dropped.add(state)
        cache.delete(path)
      }
    }
    for (const [path, , size] of files) {
      const existing = cache.get(path)
      if (existing && size < existing.consumed) {
        dropped.add(existing)
        cache.delete(path)
      }
    }
    dropSeenForStates(seenKeys, dropped)
    for (const [path, source, size, modified] of files) {
      let state = cache.get(path)
      if (state && state.size === size && state.modified === modified && state.consumed > 0) {
        compactState(state, now, since, localOffset, seenKeys)
        continue
      }
      if (!state) state = createFileState()
      state.size = size
      state.modified = modified
      try {
        await readNew(path, source, state, since, now)
        compactState(state, now, since, localOffset, seenKeys)
      } catch (error) {
        console.warn(`Usage: could not read ${path}:`, error)
        dropSeenForStates(seenKeys, new Set([state]))
        cache.delete(path)
        continue
      }
      cache.set(path, state)
    }
    pruneSeenKeys(seenKeys, now)
  })()
  try {
    await scanning
  } finally {
    scanning = null
    if (!scratchBusy && scratch && scratch.length > 256 * 1024) scratch = null
  }
}

export async function localUsage(): Promise<Record<string, unknown>> {
  await scanLogs()
  const report = aggregateStates(cache.values(), nowSecs(), localOffset, seenKeys)
  report.files = cache.size
  return reportToJson(report)
}

const PRICES = 'https://models.dev/api.json'
const FRESH = 24 * 3600
const RETRY_FETCH = 3600
let pricesLoaded = false
let pricesUpdatedAt = 0
let pricesCheckedAt = 0
let fetchingPrices: Promise<void> | null = null

async function keptPrices(): Promise<{ at: number; prices: Map<string, Price> } | null> {
  const v = (await readJsonAsync(dataPath('model-prices.json'))) as
    | { at?: unknown; prices?: Record<string, unknown> }
    | undefined
  if (!v || typeof v.at !== 'number' || !v.prices || typeof v.prices !== 'object') return null
  const prices = new Map<string, Price>()
  for (const [id, row] of Object.entries(v.prices)) {
    if (Array.isArray(row) && row.length >= 4 && row.every((x) => typeof x === 'number')) {
      prices.set(id, { input: row[0], output: row[1], cacheWrite: row[2], cacheRead: row[3] })
    }
  }
  return { at: v.at, prices }
}

function fetchPrices(): Promise<void> {
  if (fetchingPrices) return fetchingPrices
  pricesCheckedAt = nowSecs()
  fetchingPrices = (async () => {
    try {
      const response = await fetch(PRICES, { signal: AbortSignal.timeout(15_000) })
      if (!response.ok) return
      const prices = parsePriceList(await response.text())
      if (prices.size < 50) return
      const now = nowSecs()
      const rows = Object.fromEntries(
        [...prices].map(([id, p]) => [id, [p.input, p.output, p.cacheWrite, p.cacheRead]]),
      )
      await mkdir(dataPath(''), { recursive: true })
      await writeFile(dataPath('model-prices.json'), JSON.stringify({ at: now, prices: rows }))
      pricesUpdatedAt = now
      setLivePrices(prices)
    } catch {}
  })().finally(() => {
    fetchingPrices = null
  })
  return fetchingPrices
}

async function refreshPrices(): Promise<void> {
  if (process.env.ARIES_E2E) return
  const now = nowSecs()
  if (!pricesLoaded) {
    const kept = await keptPrices()
    pricesLoaded = true
    if (kept) {
      setLivePrices(kept.prices)
      pricesUpdatedAt = kept.at
      if (now - kept.at > FRESH) void fetchPrices()
    } else {
      await fetchPrices()
    }
    return
  }
  if (now - pricesUpdatedAt > FRESH && now - pricesCheckedAt > RETRY_FETCH) void fetchPrices()
}

export interface Spend {
  spent: number
  cap: number
}

let measured = new Map<string, Spend>()

export const measuredSpends = (): Record<string, Spend> => Object.fromEntries(measured)

export function spaceCaps(): Record<string, number> {
  const v = readJson(dataPath('space-limits.json'))
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
  return Object.fromEntries(
    Object.entries(v).filter((e): e is [string, number] => typeof e[1] === 'number' && e[1] > 0),
  )
}

export async function setSpaceCap(home: string, cap: number | null): Promise<void> {
  const all = spaceCaps()
  if (cap !== null && Number.isFinite(cap) && cap > 0) all[home] = Math.round(cap * 100) / 100
  else delete all[home]
  await mkdir(dataPath(''), { recursive: true })
  await writeFile(dataPath('space-limits.json'), JSON.stringify(all))
  await measureSpaces()
}

const agentSessionCache = new Map<string, { mtimeMs: number; sessionId: string | null }>()

async function sessionIds(home: string): Promise<string[]> {
  const out = new Set<string>()
  const seen = new Set<string>()
  const root = join(home, 'agents')
  const prefix = `${root}/`
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()!
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(path)
      } else if (entry.name.endsWith('.json')) {
        const meta = await stat(path).catch(() => null)
        if (!meta?.isFile()) continue
        seen.add(path)
        const cached = agentSessionCache.get(path)
        if (cached && cached.mtimeMs === meta.mtimeMs) {
          if (cached.sessionId) out.add(cached.sessionId)
          continue
        }
        let sessionId: string | null = null
        try {
          const v = JSON.parse(await readFile(path, 'utf8')) as { persistence?: { sessionId?: unknown } }
          const id = v.persistence?.sessionId
          if (typeof id === 'string' && id.length >= 8) sessionId = id
        } catch {}
        agentSessionCache.set(path, { mtimeMs: meta.mtimeMs, sessionId })
        if (sessionId) out.add(sessionId)
      }
    }
  }
  for (const path of agentSessionCache.keys()) {
    if (path.startsWith(prefix) && !seen.has(path)) agentSessionCache.delete(path)
  }
  return [...out]
}

function buildSessionFileIndex(): {
  byStem: Map<string, FileState[]>
  byUuid: Map<string, FileState[]>
  all: [string, FileState][]
} {
  const byStem = new Map<string, FileState[]>()
  const byUuid = new Map<string, FileState[]>()
  const all: [string, FileState][] = []
  const push = (map: Map<string, FileState[]>, key: string, state: FileState) => {
    const list = map.get(key)
    if (list) list.push(state)
    else map.set(key, [state])
  }
  for (const [path, state] of cache) {
    const name = basename(path)
    all.push([name, state])
    const stem = name.endsWith('.jsonl') ? name.slice(0, -6) : name
    push(byStem, stem, state)
    const m = UUID_RE.exec(stem)
    if (m) push(byUuid, m[1].toLowerCase(), state)
  }
  return { byStem, byUuid, all }
}

export async function measureSpaces(): Promise<void> {
  const caps = spaceCaps()
  if (!Object.keys(caps).length) {
    measured = new Map()
    return
  }
  await scanLogs()
  const index = buildSessionFileIndex()
  const now = nowSecs()
  const next = new Map<string, Spend>()
  for (const [home, cap] of Object.entries(caps)) {
    const ids = await sessionIds(home)
    const matched = new Set<FileState>()
    for (const id of ids) {
      const exact = index.byStem.get(id)
      const uuid = index.byUuid.get(id.toLowerCase())
      if (exact) for (const f of exact) matched.add(f)
      if (uuid) for (const f of uuid) matched.add(f)
      if (!exact && !uuid && !UUID_RE.test(id)) {
        for (const [name, f] of index.all) if (name.includes(id)) matched.add(f)
      }
    }
    next.set(home, { spent: matched.size ? monthCostStates(matched, now, localOffset, seenKeys) : 0, cap })
  }
  measured = next
}

export const spaceSpend = (home: string): Spend | undefined => measured.get(home)

export function spaceOver(home: string | null): boolean {
  const s = home ? measured.get(home) : undefined
  return !!s && s.spent >= s.cap
}

export function runInTerminal(command: string): void {
  if (process.platform !== 'darwin' || typeof command !== 'string' || !command.trim()) return
  const path = join(tmpdir(), 'aries-sign-in.command')
  const shown = command.replace(/'/g, '')
  writeFileSync(
    path,
    `#!/bin/bash\nclear\necho '${shown}'\necho\n${command}\necho\necho 'Done: you can close this window and go back to Aries.'\n`,
    { mode: 0o700 },
  )
  execFile('/usr/bin/open', [path], () => {})
}
