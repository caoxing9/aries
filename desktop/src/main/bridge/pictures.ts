import { createHash } from 'node:crypto'
import { access, open, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dataPath, isObject, writePrivateAsync } from './files'

const MAX_MISSED = 500
const MISSED_TTL_MS = 20_000
const MAX_HEADERS = 2000
const MAX_SEARCH_CONCURRENCY = 2
const HEADER_CHUNK_BYTES = 4096
const MAX_HEADER_BYTES = 256 * 1024
const STREAM_CHUNK = 64 * 1024
const MAX_LINE_BYTES = 64 * 1024 * 1024
const CODEX_INDEX_TTL_MS = 5000
const MAX_SENT_BYTES = 256 * 1024 * 1024
const MAX_SENT_FILES = 1000
const PRUNE_EVERY_WRITES = 20
const PRUNE_INTERVAL_MS = 30_000
const INPUT_IMAGE_NEEDLE = Buffer.from('input_image', 'utf8')
const UUID_TAIL = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i

const dir = (): string => dataPath('sent-pictures')

const idKey = (id: string): string => id.replace(/[^A-Za-z0-9-]/g, '').slice(0, 80)

export const claudeFolder = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-')

export function textKey(text: string): string {
  let h = 0xcbf29ce484222325n
  for (const b of Buffer.from(text.trim(), 'utf8')) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn
  return `t-${h.toString(16).padStart(16, '0')}`
}

export function addBoundedSet(set: Set<string>, key: string, max = MAX_MISSED): void {
  if (set.has(key)) set.delete(key)
  set.add(key)
  while (set.size > max) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

export function setBoundedMap<V>(map: Map<string, V>, key: string, value: V, max = MAX_HEADERS): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function missKey(cwd: string, messageId: string, text: string): string {
  return createHash('sha256').update(`${cwd}\0${messageId}\0${text}`).digest('base64url').slice(0, 22)
}

let writesSincePrune = 0
let lastPruneAt = 0
let pruning: Promise<number> | null = null

export async function pruneSent(maxBytes = MAX_SENT_BYTES, maxFiles = MAX_SENT_FILES): Promise<number> {
  if (pruning) return pruning
  pruning = (async () => {
    const folder = dir()
    let names: string[]
    try {
      names = await readdir(folder)
    } catch {
      return 0
    }
    const entries: { path: string; size: number; at: number }[] = []
    let totalBytes = 0
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const path = join(folder, name)
      try {
        const s = await stat(path)
        if (!s.isFile()) continue
        totalBytes += s.size
        entries.push({ path, size: s.size, at: s.mtimeMs })
      } catch {}
    }
    if (totalBytes <= maxBytes && entries.length <= maxFiles) return 0
    entries.sort((a, b) => a.at - b.at)
    let remaining = entries.length
    let removed = 0
    for (const entry of entries) {
      if (totalBytes <= maxBytes && remaining <= maxFiles) break
      try {
        await unlink(entry.path)
        totalBytes -= entry.size
        remaining -= 1
        removed += 1
      } catch {}
    }
    return removed
  })().finally(() => {
    lastPruneAt = Date.now()
    writesSincePrune = 0
    pruning = null
  })
  return pruning
}

function schedulePrune(): void {
  writesSincePrune += 1
  if (writesSincePrune < PRUNE_EVERY_WRITES && Date.now() - lastPruneAt < PRUNE_INTERVAL_MS) return
  void pruneSent().catch(() => {})
}

async function sameWords(words: string): Promise<string[]> {
  try {
    const v = JSON.parse(await readFile(join(dir(), `${words}.json`), 'utf8')) as { see?: unknown }
    return Array.isArray(v.see)
      ? v.see
          .filter((i): i is string => typeof i === 'string')
          .map(idKey)
          .filter(Boolean)
      : []
  } catch {
    return []
  }
}

const inFlightWrites = new Map<string, Promise<void>>()

function enqueueWrite(keys: string[], run: () => Promise<void>): Promise<void> {
  const unique = [...new Set(keys.filter(Boolean))]
  const previous = unique.flatMap((k) => {
    const p = inFlightWrites.get(k)
    return p ? [p] : []
  })
  const task = (previous.length ? Promise.all(previous) : Promise.resolve()).then(run).catch(() => {})
  const tracked = task.finally(() => {
    for (const k of unique) {
      if (inFlightWrites.get(k) === tracked) inFlightWrites.delete(k)
    }
  })
  for (const k of unique) inFlightWrites.set(k, tracked)
  return tracked
}

async function waitForWrites(keys: string[]): Promise<void> {
  for (;;) {
    const pending = [...new Set(keys.filter(Boolean))]
      .map((k) => inFlightWrites.get(k))
      .filter((p): p is Promise<void> => p !== undefined)
    if (pending.length === 0) return
    await Promise.all(pending)
  }
}

export function keep(messageId: string, text: string, pictures: string[]): Promise<void> {
  const key = idKey(messageId)
  if (!key || pictures.length === 0) return Promise.resolve()
  const trimmed = text.trim()
  const words = trimmed ? textKey(text) : ''
  invalidateMissed(messageId, trimmed)
  return enqueueWrite([key, words], async () => {
    const wrote = await writePrivateAsync(join(dir(), `${key}.json`), pictures)
    if (!wrote) return
    if (words) {
      const ids = await sameWords(words)
      if (!ids.includes(key)) {
        ids.push(key)
        await writePrivateAsync(join(dir(), `${words}.json`), { see: ids })
      }
    }
    schedulePrune()
  })
}

export function keepForText(text: string, pictures: string[]): Promise<void> {
  const trimmed = text.trim()
  const key = textKey(text)
  if (!key || pictures.length === 0) return Promise.resolve()
  invalidateMissed('', trimmed)
  return enqueueWrite([key], async () => {
    const wrote = await writePrivateAsync(join(dir(), `${key}.json`), pictures)
    if (wrote) schedulePrune()
  })
}

async function read(key: string, depth = 0): Promise<string[] | null> {
  try {
    const v = JSON.parse(await readFile(join(dir(), `${key}.json`), 'utf8')) as unknown
    if (Array.isArray(v)) return v.filter((p): p is string => typeof p === 'string')
    if (isObject(v) && depth < 2 && Array.isArray(v.see)) {
      const ids = v.see
        .filter((i): i is string => typeof i === 'string')
        .map(idKey)
        .filter(Boolean)
      const last = ids.at(-1)
      return last ? read(last, depth + 1) : null
    }
    return null
  } catch {
    return null
  }
}

export async function of(messageId: string, text: string): Promise<string[]> {
  const key = idKey(messageId)
  const words = text.trim() ? textKey(text) : ''
  await waitForWrites([key, words])
  const byId = key ? await read(key) : null
  if (byId) return byId
  if (!words) return []
  return (await read(words)) ?? []
}

export function keepFrom(frame: unknown): void {
  const m = isObject(frame) ? frame.message : undefined
  if (!isObject(m) || !Array.isArray(m.images)) return
  const pictures = m.images.flatMap((i) =>
    isObject(i) && typeof i.mimeType === 'string' && typeof i.data === 'string'
      ? [`data:${i.mimeType};base64,${i.data}`]
      : [],
  )
  if (pictures.length === 0) return
  if (typeof m.messageId === 'string' && idKey(m.messageId)) {
    void keep(m.messageId, typeof m.text === 'string' ? m.text : '', pictures)
  } else {
    const text = typeof m.initialPrompt === 'string' ? m.initialPrompt : typeof m.text === 'string' ? m.text : null
    if (text !== null) void keepForText(text, pictures)
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export async function agentRoots(kind: 'claude' | 'codex'): Promise<string[]> {
  const home = homedir()
  const candidates =
    kind === 'claude'
      ? (() => {
          const configured = (process.env.CLAUDE_CONFIG_DIR ?? '').trim()
          return configured
            ? configured.split(',').map((d) => join(d.trim(), 'projects'))
            : [join(home, '.config/claude/projects'), join(home, '.claude/projects')]
        })()
      : (() => {
          const codexHome = process.env.CODEX_HOME || join(home, '.codex')
          return [join(codexHome, 'sessions'), join(codexHome, 'archived_sessions')]
        })()
  const checks = await Promise.all(candidates.map(pathExists))
  return candidates.filter((_, i) => checks[i])
}

interface IndexedFile {
  path: string
  name: string
  at: number
}

interface CachedDir {
  mtimeMs: number
  subdirs: string[]
  files: IndexedFile[]
}

async function listJsonlAsync(dirPath: string, maxDepth = 6): Promise<IndexedFile[]> {
  const out: IndexedFile[] = []
  const walk = async (d: string, depth: number): Promise<void> => {
    let entries
    try {
      entries = await readdir(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(d, entry.name)
      if (entry.isDirectory()) {
        if (depth < maxDepth) await walk(path, depth + 1)
      } else if (entry.name.endsWith('.jsonl')) {
        try {
          const s = await stat(path)
          if (s.isFile()) out.push({ path, name: entry.name, at: s.mtimeMs })
        } catch {}
      }
    }
  }
  await walk(dirPath, 0)
  out.sort((a, b) => b.at - a.at)
  return out
}

let codexRootsKey = ''
let codexRefreshedAt = 0
let codexRefreshInFlight: Promise<IndexedFile[]> | null = null
let codexFiles: IndexedFile[] = []
let codexByUuid = new Map<string, string>()
const codexDirCache = new Map<string, CachedDir>()

async function refreshCodexDir(d: string, depth: number, seenDirs: Set<string>, out: IndexedFile[]): Promise<void> {
  let info
  try {
    info = await stat(d)
  } catch {
    codexDirCache.delete(d)
    return
  }
  if (!info.isDirectory()) return
  seenDirs.add(d)
  const cached = codexDirCache.get(d)
  if (cached && cached.mtimeMs === info.mtimeMs) {
    const refreshed: IndexedFile[] = []
    for (const file of cached.files) {
      try {
        const s = await stat(file.path)
        if (s.isFile()) refreshed.push({ path: file.path, name: file.name, at: s.mtimeMs })
      } catch {}
    }
    cached.files = refreshed
    out.push(...refreshed)
    if (depth < 8) {
      for (const sub of cached.subdirs) await refreshCodexDir(sub, depth + 1, seenDirs, out)
    }
    return
  }
  let entries
  try {
    entries = await readdir(d, { withFileTypes: true })
  } catch {
    codexDirCache.delete(d)
    return
  }
  const subdirs: string[] = []
  const files: IndexedFile[] = []
  for (const entry of entries) {
    const path = join(d, entry.name)
    if (entry.isDirectory()) {
      subdirs.push(path)
    } else if (entry.name.endsWith('.jsonl')) {
      try {
        const s = await stat(path)
        if (s.isFile()) files.push({ path, name: entry.name, at: s.mtimeMs })
      } catch {}
    }
  }
  codexDirCache.set(d, { mtimeMs: info.mtimeMs, subdirs, files })
  out.push(...files)
  if (depth < 8) {
    for (const sub of subdirs) await refreshCodexDir(sub, depth + 1, seenDirs, out)
  }
}

async function getCodexFiles(force = false): Promise<{ files: IndexedFile[]; cached: boolean }> {
  const roots = await agentRoots('codex')
  const key = roots.join('\0')
  if (key !== codexRootsKey) {
    codexRootsKey = key
    codexRefreshedAt = 0
    codexFiles = []
    codexByUuid = new Map()
    codexDirCache.clear()
  }
  if (roots.length === 0) return { files: [], cached: false }
  if (!force && codexRefreshedAt > 0 && Date.now() - codexRefreshedAt < CODEX_INDEX_TTL_MS) {
    return { files: codexFiles, cached: true }
  }
  if (codexRefreshInFlight) {
    const current = codexRefreshInFlight
    if (!force) return { files: await current, cached: codexRefreshedAt > 0 }
    await current
    if (codexRefreshInFlight) return { files: await codexRefreshInFlight, cached: false }
  }
  let run!: Promise<IndexedFile[]>
  run = (async () => {
    try {
      const seenDirs = new Set<string>()
      const found: IndexedFile[] = []
      for (const root of roots) await refreshCodexDir(root, 0, seenDirs, found)
      for (const dirKey of codexDirCache.keys()) {
        if (!seenDirs.has(dirKey)) codexDirCache.delete(dirKey)
      }
      found.sort((a, b) => b.at - a.at)
      const byUuid = new Map<string, string>()
      for (const f of found) {
        const m = UUID_TAIL.exec(f.name)
        if (m && !byUuid.has(m[1].toLowerCase())) byUuid.set(m[1].toLowerCase(), f.path)
      }
      codexFiles = found
      codexByUuid = byUuid
      codexRefreshedAt = Date.now()
      return found
    } finally {
      if (codexRefreshInFlight === run) codexRefreshInFlight = null
    }
  })()
  codexRefreshInFlight = run
  return { files: await run, cached: false }
}

export async function findCodexSession(session: string): Promise<string | null> {
  if (!session) return null
  const lookup = (files: IndexedFile[]): string | null => {
    const direct = codexByUuid.get(session.toLowerCase())
    if (direct) return direct
    const wanted = `${session}.jsonl`
    return files.find((f) => f.name === wanted || f.path.endsWith(wanted))?.path ?? null
  }
  const first = await getCodexFiles(false)
  const found = lookup(first.files)
  if (found || !first.cached) return found
  const refreshed = await getCodexFiles(true)
  return lookup(refreshed.files)
}

const headerCache = new Map<string, { at: number; cwd: string | null }>()

export async function readFirstLine(path: string, maxBytes = MAX_HEADER_BYTES): Promise<string> {
  let handle
  try {
    handle = await open(path, 'r')
  } catch {
    return ''
  }
  try {
    const chunks: Buffer[] = []
    let total = 0
    let chunkSize = Math.min(HEADER_CHUNK_BYTES, maxBytes)
    while (total < maxBytes) {
      const toRead = Math.min(chunkSize, maxBytes - total)
      const buf = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await handle.read(buf, 0, toRead, total)
      if (bytesRead <= 0) break
      const part = buf.subarray(0, bytesRead)
      const nl = part.indexOf(10)
      if (nl >= 0) {
        chunks.push(part.subarray(0, nl))
        total += nl
        break
      }
      chunks.push(part)
      total += bytesRead
      chunkSize = Math.min(32 * 1024, maxBytes - total)
    }
    if (total === 0) return ''
    return (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total)).toString('utf8')
  } finally {
    await handle.close()
  }
}

function extractCwdFromPrefix(line: string): string | null {
  const m = /"cwd"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(line)
  if (!m) return null
  try {
    const parsed = JSON.parse(`"${m[1]}"`) as unknown
    return typeof parsed === 'string' ? parsed : null
  } catch {
    return null
  }
}

export async function readCodexCwd(path: string, at: number): Promise<string | null> {
  const cached = headerCache.get(path)
  if (cached && cached.at === at) {
    setBoundedMap(headerCache, path, cached, MAX_HEADERS)
    return cached.cwd
  }
  let cwd: string | null = null
  const first = await readFirstLine(path)
  if (first) {
    try {
      const meta = JSON.parse(first) as { payload?: { cwd?: unknown } }
      if (typeof meta.payload?.cwd === 'string') cwd = meta.payload.cwd
    } catch {
      cwd = extractCwdFromPrefix(first)
    }
  }
  setBoundedMap(headerCache, path, { at, cwd }, MAX_HEADERS)
  return cwd
}

async function streamSearchLines(path: string, needle: Buffer, onLine: (line: string) => boolean): Promise<void> {
  let handle
  try {
    handle = await open(path, 'r')
  } catch {
    return
  }
  try {
    const buf = Buffer.allocUnsafe(STREAM_CHUNK)
    let carry: Buffer[] = []
    let carryLen = 0
    let skipping = false
    let position = 0
    const emit = (raw: Buffer): boolean => {
      if (raw.length === 0 || raw.length > MAX_LINE_BYTES) return false
      if (raw.indexOf(needle) < 0) return false
      return onLine(raw.toString('utf8'))
    }
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, STREAM_CHUNK, position)
      if (bytesRead <= 0) break
      position += bytesRead
      const part = buf.subarray(0, bytesRead)
      let start = 0
      while (start < part.length) {
        const nl = part.indexOf(10, start)
        if (skipping) {
          if (nl < 0) {
            start = part.length
            break
          }
          skipping = false
          start = nl + 1
          continue
        }
        if (nl < 0) {
          const tail = part.subarray(start)
          carryLen += tail.length
          if (carryLen > MAX_LINE_BYTES) {
            carry = []
            carryLen = 0
            skipping = true
          } else {
            carry.push(Buffer.from(tail))
          }
          break
        }
        const segment = part.subarray(start, nl)
        start = nl + 1
        if (carry.length === 0) {
          if (emit(segment)) return
        } else {
          const total = carryLen + segment.length
          if (total <= MAX_LINE_BYTES) {
            carry.push(segment)
            const full = Buffer.concat(carry, total)
            carry = []
            carryLen = 0
            if (emit(full)) return
          } else {
            carry = []
            carryLen = 0
          }
        }
      }
    }
    if (!skipping && carry.length > 0 && carryLen <= MAX_LINE_BYTES) {
      emit(carry.length === 1 ? carry[0] : Buffer.concat(carry, carryLen))
    }
  } finally {
    await handle.close()
  }
}

function claudePictures(line: string): string[] {
  try {
    const v = JSON.parse(line) as { message?: { content?: unknown } }
    const blocks = Array.isArray(v.message?.content) ? v.message.content : []
    return blocks.flatMap((b) => {
      if (!isObject(b) || b.type !== 'image' || !isObject(b.source)) return []
      const { media_type: media, data } = b.source
      return typeof media === 'string' && typeof data === 'string' && media.startsWith('image/')
        ? [`data:${media};base64,${data}`]
        : []
    })
  } catch {
    return []
  }
}

function codexPictures(line: string, id: string, text: string): string[] | null {
  try {
    const v = JSON.parse(line) as { payload?: Record<string, unknown> }
    const message = v.payload
    if (!isObject(message) || message.role !== 'user' || !Array.isArray(message.content)) return null
    const content = message.content
    const itemsOf = (kind: string, field: string) =>
      content.flatMap((c) =>
        isObject(c) && c.type === kind && typeof c[field] === 'string' ? [c[field] as string] : [],
      )
    const sameId = !!id && message.id === id
    const words = (t: string) =>
      t.replaceAll('</image>', ' ').replaceAll('<image>', ' ').split(/\s+/).filter(Boolean).join(' ')
    const texts = itemsOf('input_text', 'text')
    const sameWordsHere = !!text && (texts.some((t) => t.trim() === text) || words(texts.join(' ')) === words(text))
    if (!sameId && !sameWordsHere) return null
    const pictures = itemsOf('input_image', 'image_url').filter((u) => u.startsWith('data:image/'))
    return pictures.length ? pictures : null
  } catch {
    return null
  }
}

interface MissedEntry {
  at: number
  messageId: string
  text: string
}

const missed = new Map<string, MissedEntry>()

function invalidateMissed(messageId: string, text: string): void {
  for (const [k, entry] of missed) {
    if ((messageId && entry.messageId === messageId) || (text && entry.text === text)) {
      missed.delete(k)
    }
  }
}

const inFlight = new Map<string, Promise<string[]>>()
let activeSearches = 0
const searchWaiters: (() => void)[] = []

async function withSearchSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeSearches >= MAX_SEARCH_CONCURRENCY) {
    await new Promise<void>((resolve) => searchWaiters.push(resolve))
  }
  activeSearches += 1
  try {
    return await fn()
  } finally {
    activeSearches -= 1
    searchWaiters.shift()?.()
  }
}

async function searchRecords(cwd: string, messageId: string, text: string, key: string): Promise<string[]> {
  if (/^[0-9a-fA-F-]{36}$/.test(messageId)) {
    const needle = Buffer.from(`"uuid":"${messageId}"`, 'utf8')
    const claudeRoots = await agentRoots('claude')
    for (const root of claudeRoots) {
      const files = await listJsonlAsync(cwd ? join(root, claudeFolder(cwd)) : root)
      for (const file of files) {
        let found: string[] | null = null
        await streamSearchLines(file.path, needle, (line) => {
          found = claudePictures(line)
          return true
        })
        if (found !== null) return found
      }
    }
  }
  if (messageId || text) {
    const scanCodex = async (files: IndexedFile[]): Promise<string[] | null> => {
      for (const file of files) {
        if (cwd) {
          const fileCwd = await readCodexCwd(file.path, file.at)
          if (fileCwd !== null && fileCwd !== cwd) continue
        }
        let matched: string[] | null = null
        await streamSearchLines(file.path, INPUT_IMAGE_NEEDLE, (line) => {
          const found = codexPictures(line, messageId, text)
          if (found) matched = found
          return false
        })
        if (matched) return matched
      }
      return null
    }
    const first = await getCodexFiles(false)
    const firstTop = first.files.slice(0, 300)
    const firstMatch = await scanCodex(firstTop)
    if (firstMatch) return firstMatch
    if (first.cached) {
      const refreshed = await getCodexFiles(true)
      const seenAt = new Map(firstTop.map((f) => [f.path, f.at]))
      const changed = refreshed.files.slice(0, 300).filter((f) => seenAt.get(f.path) !== f.at)
      if (changed.length > 0) {
        const secondMatch = await scanCodex(changed)
        if (secondMatch) return secondMatch
      }
    }
  }
  setBoundedMap(missed, key, { at: Date.now(), messageId, text }, MAX_MISSED)
  return []
}

export async function findInRecords(cwd: string, messageId: string, words: string): Promise<string[]> {
  const text = words.trim()
  const key = missKey(cwd, messageId, text)
  const prevMiss = missed.get(key)
  if (prevMiss) {
    if (Date.now() - prevMiss.at < MISSED_TTL_MS) return []
    missed.delete(key)
  }
  const existing = inFlight.get(key)
  if (existing) return existing
  const promise = withSearchSlot(() => searchRecords(cwd, messageId, text, key)).finally(() => {
    inFlight.delete(key)
  })
  inFlight.set(key, promise)
  return promise
}

export function resetPictureCaches(): void {
  missed.clear()
  headerCache.clear()
  codexDirCache.clear()
  codexFiles = []
  codexByUuid = new Map()
  codexRootsKey = ''
  codexRefreshedAt = 0
}
