import { isUtf8 } from 'node:buffer'
import { createReadStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { access, readdir, readFile, stat as fsStat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { ipcMain, net, protocol, shell } from 'electron'
import { dataDir } from './bridge/files'

export const FILE_SCHEME = 'aries-file'

export function registerFileScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: FILE_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        bypassCSP: true,
        corsEnabled: true,
      },
    },
  ])
}

const pageDirs: string[] = []

export function rememberPageDir(dir: string, max = 8): void {
  const at = pageDirs.indexOf(dir)
  if (at >= 0) pageDirs.splice(at, 1)
  pageDirs.unshift(dir)
  pageDirs.length = Math.min(pageDirs.length, max)
}

export async function rootRelative(
  path: string,
  dirs: string[],
  exists: (path: string) => Promise<boolean>,
  home: string,
): Promise<string | null> {
  for (const start of dirs) {
    let dir = start
    for (let depth = 0; depth < 12 && dir && dir !== '/' && dir !== '.'; depth++) {
      const candidate = join(dir, path)
      if (await exists(candidate)) return candidate
      if (dir === home) break
      dir = dirname(dir)
    }
  }
  return null
}

function readsAsUtf8(bytes: Uint8Array): boolean {
  if (isUtf8(bytes)) return true
  const text = new TextDecoder().decode(bytes)
  const broken = text.match(/\uFFFD/g)?.length ?? 0
  const whole = text.match(/[^\0-\x7F\uFFFD]/g)?.length ?? 0
  return whole > broken * 4
}

export function textType(type: string, bytes: Uint8Array): string {
  const kind = /^text\/(?:html|plain)(?=\s*(?:;|$))/i.exec(type)?.[0]
  if (!kind || /charset=/i.test(type)) return type
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) return type
  const head = Buffer.from(bytes.subarray(0, 1024)).toString('latin1')
  if (/html$/i.test(kind) && /<meta\s[^>]*charset\s*=/i.test(head)) return type
  return readsAsUtf8(bytes) ? `${kind}; charset=utf-8` : type
}

function referrerDir(referrer: string): string | null {
  try {
    const url = new URL(referrer)
    if (url.protocol !== `${FILE_SCHEME}:`) return null
    const path = decodeURIComponent(url.pathname)
    return path.length > 1 ? dirname(path) : null
  } catch {
    return null
  }
}

const expand = (path: string): string => (path.startsWith('~/') ? join(homedir(), path.slice(2)) : path)

export interface FileStat {
  exists: boolean
  dir: boolean
  size: number
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function stat(path: string): Promise<FileStat> {
  try {
    const s = await fsStat(expand(path))
    return { exists: true, dir: s.isDirectory(), size: s.size }
  } catch {
    return { exists: false, dir: false, size: 0 }
  }
}

async function roots(kind: 'claude' | 'codex'): Promise<string[]> {
  const home = homedir()
  const candidates =
    kind === 'claude'
      ? (() => {
          const config = process.env.CLAUDE_CONFIG_DIR?.trim()
          return config
            ? config.split(',').map((d) => join(d.trim(), 'projects'))
            : [join(home, '.config/claude/projects'), join(home, '.claude/projects')]
        })()
      : (() => {
          const codex = process.env.CODEX_HOME || join(home, '.codex')
          return [join(codex, 'sessions'), join(codex, 'archived_sessions')]
        })()
  const checks = await Promise.all(candidates.map(pathExists))
  return candidates.filter((_, i) => checks[i])
}

async function records(
  dir: string,
  depth = 0,
  out: { path: string; at: number }[] = [],
): Promise<{ path: string; at: number }[]> {
  if (depth > 6) return out
  let names: string[] = []
  try {
    names = await readdir(dir)
  } catch {
    return out
  }
  for (const name of names) {
    const path = join(dir, name)
    try {
      const s = await fsStat(path)
      if (s.isDirectory()) await records(path, depth + 1, out)
      else if (name.endsWith('.jsonl')) out.push({ path, at: s.mtimeMs })
    } catch {}
  }
  if (depth === 0) out.sort((a, b) => b.at - a.at)
  return out
}

export const claudeFolder = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-')

const MAX_MISSED = 500
const MAX_PATHS = 500

const missed = new Set<string>()

export function addBoundedSet(set: Set<string>, key: string, max = MAX_MISSED): void {
  if (set.has(key)) set.delete(key)
  set.add(key)
  while (set.size > max) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

export function setBoundedMap<V>(map: Map<string, V>, key: string, value: V, max = MAX_PATHS): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function claudePictures(line: string): string[] {
  try {
    const v = JSON.parse(line)
    const blocks = v?.message?.content
    if (!Array.isArray(blocks)) return []
    return blocks
      .filter((b) => b?.type === 'image' && String(b?.source?.media_type ?? '').startsWith('image/') && b?.source?.data)
      .map((b) => `data:${b.source.media_type};base64,${b.source.data}`)
  } catch {
    return []
  }
}

function codexPictures(line: string, id: string, text: string): string[] | null {
  try {
    const message = JSON.parse(line)?.payload
    if (message?.role !== 'user' || !Array.isArray(message.content)) return null
    const of = (kind: string, key: string): string[] =>
      message.content
        .filter((c: { type?: string }) => c?.type === kind)
        .map((c: Record<string, unknown>) => c[key])
        .filter((x: unknown) => typeof x === 'string')
    const sameId = !!id && message.id === id
    const words = (t: string) =>
      t
        .replace(/<\/?image>/g, ' ')
        .split(/\s+/)
        .filter(Boolean)
        .join(' ')
    const texts = of('input_text', 'text')
    const sameWords = !!text && (texts.some((t) => t.trim() === text) || words(texts.join(' ')) === words(text))
    if (!sameId && !sameWords) return null
    const pictures = of('input_image', 'image_url').filter((u) => u.startsWith('data:image/'))
    return pictures.length ? pictures : null
  } catch {
    return null
  }
}

async function agentPictures(cwd: string, messageId: string, text: string): Promise<string[]> {
  const key = `${cwd}\n${messageId}\n${text}`
  if (missed.has(key)) return []
  if (/^[0-9a-f-]{36}$/i.test(messageId)) {
    const needle = `"uuid":"${messageId}"`
    for (const root of await roots('claude')) {
      for (const file of await records(cwd ? join(root, claudeFolder(cwd)) : root)) {
        const body = await readFile(file.path, 'utf8').catch(() => '')
        const line = body.split('\n').find((l) => l.includes(needle))
        if (line) return claudePictures(line)
      }
    }
  }
  const t = text.trim()
  if (messageId || t) {
    const codexRoots = await roots('codex')
    const allFiles = (await Promise.all(codexRoots.map((r) => records(r)))).flat()
    allFiles.sort((a, b) => b.at - a.at)
    const files = allFiles.slice(0, 300)
    for (const file of files) {
      const body = await readFile(file.path, 'utf8').catch(() => '')
      const lines = body.split('\n')
      if (cwd) {
        try {
          const first = JSON.parse(lines[0] ?? '{}')
          if (typeof first?.payload?.cwd === 'string' && first.payload.cwd !== cwd) continue
        } catch {}
      }
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('input_image')) continue
        const found = codexPictures(lines[i], messageId, t)
        if (found) return found
      }
    }
  }
  addBoundedSet(missed, key, MAX_MISSED)
  return []
}

const sentDir = (): string => join(dataDir(), 'sent-pictures')
const idKey = (id: string): string => id.replace(/[^A-Za-z0-9-]/g, '').slice(0, 80)

export function textKey(text: string): string {
  let hash = 0xcbf29ce484222325n
  for (const b of Buffer.from(text.trim(), 'utf8')) hash = ((hash ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn
  return `t-${hash.toString(16).padStart(16, '0')}`
}

function readSent(key: string, depth = 0): string[] | null {
  try {
    const v = JSON.parse(readFileSync(join(sentDir(), `${key}.json`), 'utf8'))
    if (Array.isArray(v)) return v.filter((p) => typeof p === 'string')
    if (depth === 0 && Array.isArray(v?.see) && v.see.length) return readSent(idKey(String(v.see[v.see.length - 1])), 1)
  } catch {}
  return null
}

function sentPictures(messageId: string, text: string): string[] {
  const byId = idKey(messageId) ? readSent(idKey(messageId)) : null
  return byId ?? (text.trim() ? (readSent(textKey(text)) ?? []) : [])
}

function keepSent(messageId: string, text: string, pictures: string[]): void {
  const key = idKey(messageId)
  if (!key || !pictures.length) return
  mkdirSync(sentDir(), { recursive: true })
  if (text.trim()) {
    const words = textKey(text)
    let ids: string[] = []
    try {
      ids = JSON.parse(readFileSync(join(sentDir(), `${words}.json`), 'utf8')).see ?? []
    } catch {}
    if (!ids.includes(key)) writeFileSync(join(sentDir(), `${words}.json`), JSON.stringify({ see: [...ids, key] }))
  }
  writeFileSync(join(sentDir(), `${key}.json`), JSON.stringify(pictures))
}

const paths = new Map<string, { path: string | null; at: number }>()

async function recordOf(provider: string, cwd: string, session: string): Promise<string | null> {
  const known = paths.get(session)
  if (known && (known.path || Date.now() - known.at < 60_000)) {
    setBoundedMap(paths, session, known, MAX_PATHS)
    return known.path
  }
  let found: string | null = null
  if (provider === 'claude') {
    for (const root of await roots('claude')) {
      const path = join(root, claudeFolder(cwd), `${session}.jsonl`)
      if (await pathExists(path)) {
        found = path
        break
      }
    }
  } else if (provider === 'codex') {
    const wanted = `${session}.jsonl`
    const codexRoots = await roots('codex')
    const allFiles = (await Promise.all(codexRoots.map((r) => records(r)))).flat()
    found = allFiles.find((f) => f.path.endsWith(wanted))?.path ?? null
  }
  setBoundedMap(paths, session, { path: found, at: Date.now() }, MAX_PATHS)
  return found
}

async function stampOf(
  provider: string,
  cwd: string,
  session: string,
): Promise<{ size: number; modified: number } | null> {
  const path = await recordOf(provider, cwd, session)
  if (!path) return null
  try {
    const s = await fsStat(path)
    return { size: s.size, modified: s.mtimeMs }
  } catch {
    return null
  }
}

export function registerTimeline(): void {
  protocol.handle(FILE_SCHEME, async (request) => {
    const url = new URL(request.url)
    const requested = decodeURIComponent(url.pathname)
    let path = requested
    if (!(await pathExists(path))) {
      const from = referrerDir(request.referrer)
      const found = await rootRelative(requested, from ? [from, ...pageDirs] : pageDirs, pathExists, homedir())
      if (found) path = found
    }
    if (/\.html?$/i.test(path)) rememberPageDir(dirname(path))
    const file = await net.fetch(`file://${encodeURI(path).replace(/#/g, '%23').replace(/\?/g, '%3F')}`)
    const headers = new Headers(file.headers)
    headers.set('Access-Control-Allow-Origin', '*')
    headers.set('Accept-Ranges', 'bytes')
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range') ?? '')
    if (file.ok && range) {
      void file.body?.cancel()
      const size = (await fsStat(path)).size
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
      if (start >= size || start > end) {
        headers.set('Content-Range', `bytes */${size}`)
        return new Response(null, { status: 416, headers })
      }
      headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
      headers.set('Content-Length', String(end - start + 1))
      const body = Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream
      return new Response(body, { status: 206, headers })
    }
    const type = headers.get('Content-Type') ?? ''
    if (file.ok && /^text\/(html|plain)\b/i.test(type)) {
      const bytes = new Uint8Array(await file.arrayBuffer())
      headers.set('Content-Type', textType(type, bytes))
      return new Response(bytes, { status: file.status, statusText: file.statusText, headers })
    }
    return new Response(file.body, { status: file.status, statusText: file.statusText, headers })
  })
  ipcMain.handle('files:stat', async (_event, list: unknown) =>
    Array.isArray(list) ? Promise.all(list.map((p) => stat(String(p)))) : [],
  )
  ipcMain.handle('shell:openPath', async (_event, path: unknown) => {
    if (typeof path !== 'string' || !(path.startsWith('/') || path.startsWith('~/'))) return 'Not a path'
    return shell.openPath(expand(path))
  })
  ipcMain.handle('pictures:find', async (_event, cwd: unknown, messageId: unknown, text: unknown) => {
    const [c, id, t] = [String(cwd ?? ''), String(messageId ?? ''), String(text ?? '')]
    const kept = sentPictures(id, t)
    if (kept.length) return kept
    return agentPictures(c, id, t)
  })
  ipcMain.handle('pictures:keep', (_event, messageId: unknown, text: unknown, pictures: unknown) => {
    if (typeof messageId !== 'string' || !Array.isArray(pictures)) return
    try {
      keepSent(
        messageId,
        String(text ?? ''),
        pictures.filter((p): p is string => typeof p === 'string'),
      )
    } catch {}
  })
  ipcMain.handle('follow:stamps', async (_event, list: unknown) => {
    if (!Array.isArray(list)) return []
    return Promise.all(
      list.map((w: { provider?: string; cwd?: string; session?: string }) =>
        stampOf(String(w.provider ?? ''), String(w.cwd ?? ''), String(w.session ?? '')),
      ),
    )
  })
}
