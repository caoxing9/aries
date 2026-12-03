// This computer's session logs, read for the Usage page, and a shared
// space's monthly cap: what its conversations cost this calendar month,
// measured every five minutes; past its cap, the devices that reach the
// space through this Mac's bridge cannot send messages or start
// conversations there (`bridge.ts` asks `spaceOver`). No Electron here: the
// bridge, which the interop tests run in Node, asks it too; `usage.ts` hands
// it to the page.
//
// Only new and changed log files are read again: each file's place is kept
// with what was read of it. The prices come from models.dev's list, fetched
// at most once a day into `~/.aries/model-prices.json`.

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  aggregate,
  claudeLine,
  type CodexState,
  codexLine,
  codexState,
  type Entry,
  monthCost,
  nowSecs,
  parsePriceList,
  type Price,
  reportToJson,
  setLivePrices,
  type Source,
} from '../shared/usage'
import { dataPath, readJson } from './bridge/files'

const LOOK_BACK = 31 * 86_400

interface FileState {
  size: number
  modified: number
  /** Bytes read so far (whole lines only). */
  consumed: number
  codex: CodexState
  entries: Entry[]
}

const cache = new Map<string, FileState>()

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

async function walk(
  dir: string,
  source: Source,
  since: number,
  depth: number,
  out: [string, Source, number, number][],
): Promise<void> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return
  }
  for (const name of names) {
    const path = join(dir, name)
    let meta
    try {
      meta = await stat(path)
    } catch {
      continue
    }
    if (meta.isDirectory()) {
      if (depth < 8) await walk(path, source, since, depth + 1, out)
    } else if (name.endsWith('.jsonl') && meta.mtimeMs / 1000 >= since) {
      out.push([path, source, meta.size, meta.mtimeMs])
    }
  }
}

// Read this much at a time: a session log can be larger than the longest
// string Node can make (about 512 MiB).
const CHUNK = 8 << 20
// A line longer than this is a tool's output, never a turn's usage: skipped.
const LONGEST_LINE = 64 << 20

/**
 * Hands each whole line of the file between `from` and `to` to `line`, a
 * chunk at a time; the place after the last whole line handed (or
 * skipped), from which to read next time.
 */
export async function readLines(
  path: string,
  from: number,
  to: number,
  line: (text: string) => void,
  chunk = CHUNK,
  longest = LONGEST_LINE,
): Promise<number> {
  const handle = await open(path, 'r')
  let consumed = from
  try {
    const buf = Buffer.alloc(chunk)
    // The start of a line not ended yet, and whether it is one too long to keep.
    let carry = Buffer.alloc(0)
    let skipping = false
    let at = from
    while (at < to) {
      const { bytesRead } = await handle.read(buf, 0, Math.min(chunk, to - at), at)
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
        carry = Buffer.concat([carry, part.subarray(start)])
        if (carry.length > longest) {
          carry = Buffer.alloc(0)
          skipping = true
        }
        continue
      }
      const text = Buffer.concat([carry, part.subarray(start, end + 1)]).toString('utf8')
      // Copied: `buf` is read into again.
      carry = Buffer.from(part.subarray(end + 1))
      consumed = base + end + 1
      for (const l of text.split('\n')) if (l && l.length <= longest) line(l)
    }
  } finally {
    await handle.close()
  }
  return consumed
}

/** Reads what was added to the file since last time, up to its last whole line. */
async function readNew(path: string, source: Source, state: FileState, oldest: number): Promise<void> {
  if (state.size <= state.consumed) return
  state.consumed = await readLines(path, state.consumed, state.size, (line) => {
    const entry = source === 'claude' ? claudeLine(line) : codexLine(state.codex, line)
    if (entry && entry.at >= oldest) state.entries.push(entry)
  })
}

let scanning: Promise<void> | null = null

/** Reads the logs as they are now (only what changed). */
async function scanLogs(): Promise<void> {
  if (scanning) return scanning
  scanning = (async () => {
    await refreshPrices()
    const now = nowSecs()
    const since = now - LOOK_BACK
    const files: [string, Source, number, number][] = []
    const seen = new Set<string>()
    for (const [source, root] of roots()) {
      if (!existsSync(root)) continue
      const real = await realpath(root).catch(() => root)
      if (seen.has(real)) continue
      seen.add(real)
      await walk(root, source, since, 0, files)
    }
    const present = new Set(files.map(([path]) => path))
    for (const path of cache.keys()) if (!present.has(path)) cache.delete(path)
    for (const [path, source, size, modified] of files) {
      let state = cache.get(path)
      if (state && state.size === size && state.modified === modified && state.consumed > 0) continue
      if (!state || size < state.consumed)
        state = { size: 0, modified: 0, consumed: 0, codex: codexState(), entries: [] }
      state.size = size
      state.modified = modified
      // One log that cannot be read leaves the others counted; it is read
      // from its start next time.
      try {
        await readNew(path, source, state, since)
      } catch (error) {
        console.warn(`Usage: could not read ${path}:`, error)
        cache.delete(path)
        continue
      }
      cache.set(path, state)
    }
  })()
  try {
    await scanning
  } finally {
    scanning = null
  }
}

/** The report the Usage page shows, as JSON (`reportToJson`). */
export async function localUsage(): Promise<Record<string, unknown>> {
  await scanLogs()
  const report = aggregate(
    (function* () {
      for (const f of cache.values()) yield* f.entries
    })(),
    nowSecs(),
  )
  report.files = cache.size
  return reportToJson(report)
}

// ---------------------------------------------------------------- prices

const PRICES = 'https://models.dev/api.json'
const FRESH = 24 * 3600
let pricesLoaded = false

function keptPrices(): { at: number; prices: Map<string, Price> } | null {
  const v = readJson(dataPath('model-prices.json')) as { at?: unknown; prices?: Record<string, unknown> } | undefined
  if (!v || typeof v.at !== 'number' || !v.prices || typeof v.prices !== 'object') return null
  const prices = new Map<string, Price>()
  for (const [id, row] of Object.entries(v.prices)) {
    if (Array.isArray(row) && row.length >= 4 && row.every((x) => typeof x === 'number')) {
      prices.set(id, { input: row[0], output: row[1], cacheWrite: row[2], cacheRead: row[3] })
    }
  }
  return { at: v.at, prices }
}

async function fetchPrices(): Promise<void> {
  try {
    const response = await fetch(PRICES, { signal: AbortSignal.timeout(15_000) })
    if (!response.ok) return
    const prices = parsePriceList(await response.text())
    // A page that is not the list keeps what there was.
    if (prices.size < 50) return
    const rows = Object.fromEntries([...prices].map(([id, p]) => [id, [p.input, p.output, p.cacheWrite, p.cacheRead]]))
    mkdirSync(dataPath(''), { recursive: true })
    writeFileSync(dataPath('model-prices.json'), JSON.stringify({ at: nowSecs(), prices: rows }))
    setLivePrices(prices)
  } catch {}
}

/** The fetched prices: from the file kept, and from models.dev when that is a day old (the first fetch is waited for). */
async function refreshPrices(): Promise<void> {
  // Tests count with the table alone, and never reach the network.
  if (process.env.ARIES_E2E) return
  const kept = keptPrices()
  if (kept) {
    if (!pricesLoaded) setLivePrices(kept.prices)
    pricesLoaded = true
    if (nowSecs() - kept.at > FRESH) void fetchPrices()
  } else if (!pricesLoaded) {
    pricesLoaded = true
    await fetchPrices()
  }
}

// ---------------------------------------------------------------- a space's cap

export interface Spend {
  /** USD this calendar month. */
  spent: number
  /** USD a month. */
  cap: number
}

let measured = new Map<string, Spend>()

/** Every capped space's month, as last measured. */
export const measuredSpends = (): Record<string, Spend> => Object.fromEntries(measured)

/** The caps (USD a month) by space home (`~/.aries/space-limits.json`). */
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
  mkdirSync(dataPath(''), { recursive: true })
  writeFileSync(dataPath('space-limits.json'), JSON.stringify(all))
  await measureSpaces()
}

/** The sessions of space `home`'s conversations, as its agent records name them. */
async function sessionIds(home: string): Promise<string[]> {
  const out = new Set<string>()
  const stack = [join(home, 'agents')]
  while (stack.length) {
    const dir = stack.pop()!
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    for (const name of names) {
      const path = join(dir, name)
      const meta = await stat(path).catch(() => null)
      if (meta?.isDirectory()) stack.push(path)
      else if (name.endsWith('.json')) {
        try {
          const v = JSON.parse(await readFile(path, 'utf8')) as { persistence?: { sessionId?: unknown } }
          const id = v.persistence?.sessionId
          if (typeof id === 'string' && id.length >= 8) out.add(id)
        } catch {}
      }
    }
  }
  return [...out]
}

/** Measures every capped space's month. */
export async function measureSpaces(): Promise<void> {
  const caps = spaceCaps()
  if (!Object.keys(caps).length) {
    measured = new Map()
    return
  }
  await scanLogs()
  const next = new Map<string, Spend>()
  for (const [home, cap] of Object.entries(caps)) {
    const ids = await sessionIds(home)
    const entries = [...cache]
      .filter(([path]) => ids.some((id) => path.split('/').pop()!.includes(id)))
      .flatMap(([, f]) => f.entries)
    next.set(home, { spent: ids.length ? monthCost(entries, nowSecs()) : 0, cap })
  }
  measured = next
}

/** The month so far of capped space `home`, as last measured. */
export const spaceSpend = (home: string): Spend | undefined => measured.get(home)

/** Whether shared space `home` (`null`: this Mac's first, never capped) is past its cap. */
export function spaceOver(home: string | null): boolean {
  const s = home ? measured.get(home) : undefined
  return !!s && s.spent >= s.cap
}

// ---------------------------------------------------------------- a command in Terminal

/** Runs `command` in a Terminal window on this Mac (a sign-in, Claude Code's `/limit-reset`). */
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
