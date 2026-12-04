// What the conversation needs of this Mac: whether the
// files a reply names are here, opening one in its own app, a message's
// pictures from the agents' own records and from those kept when it was
// sent (`~/.aries/sent-pictures`, shared with the bridge), and the
// stamps of the records of conversations that may go on outside Aries.
// Local files are shown through `aries-file://` (previews of pictures,
// pages and PDFs), not `file://`.

import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { ipcMain, net, protocol, shell } from 'electron'
import { dataDir } from './bridge/files'

export const FILE_SCHEME = 'aries-file'

/** Before the app is ready: the scheme loads like a page's own files (images, frames, PDFs). */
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

const expand = (path: string): string => (path.startsWith('~/') ? join(homedir(), path.slice(2)) : path)

export interface FileStat {
  exists: boolean
  dir: boolean
  size: number
}

function stat(path: string): FileStat {
  try {
    const s = statSync(expand(path))
    return { exists: true, dir: s.isDirectory(), size: s.size }
  } catch {
    return { exists: false, dir: false, size: 0 }
  }
}

// ---------------------------------------------------------------------------
// The agents' records (`usage::scan::roots`)

function roots(kind: 'claude' | 'codex'): string[] {
  const home = homedir()
  if (kind === 'claude') {
    const config = process.env.CLAUDE_CONFIG_DIR?.trim()
    const list = config
      ? config.split(',').map((d) => join(d.trim(), 'projects'))
      : [join(home, '.config/claude/projects'), join(home, '.claude/projects')]
    return list.filter((d) => existsSync(d))
  }
  const codex = process.env.CODEX_HOME || join(home, '.codex')
  return [join(codex, 'sessions'), join(codex, 'archived_sessions')].filter((d) => existsSync(d))
}

/** The `.jsonl` files under `dir`, the latest first. */
function records(dir: string, depth = 0, out: { path: string; at: number }[] = []): { path: string; at: number }[] {
  if (depth > 6) return out
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of names) {
    const path = join(dir, name)
    try {
      const s = statSync(path)
      if (s.isDirectory()) records(path, depth + 1, out)
      else if (name.endsWith('.jsonl')) out.push({ path, at: s.mtimeMs })
    } catch {}
  }
  if (depth === 0) out.sort((a, b) => b.at - a.at)
  return out
}

/** The name Claude Code gives a folder's conversations. */
export const claudeFolder = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-')

// ---------------------------------------------------------------------------
// Pictures

const missed = new Set<string>()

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

/** A message's pictures in the agents' records on this Mac (`agent_pictures::find`). */
async function agentPictures(cwd: string, messageId: string, text: string): Promise<string[]> {
  const key = `${cwd}\n${messageId}\n${text}`
  if (missed.has(key)) return []
  if (/^[0-9a-f-]{36}$/i.test(messageId)) {
    const needle = `"uuid":"${messageId}"`
    for (const root of roots('claude')) {
      for (const file of records(cwd ? join(root, claudeFolder(cwd)) : root)) {
        const body = await readFile(file.path, 'utf8').catch(() => '')
        const line = body.split('\n').find((l) => l.includes(needle))
        if (line) return claudePictures(line)
      }
    }
  }
  const t = text.trim()
  if (messageId || t) {
    const files = roots('codex')
      .flatMap((r) => records(r))
      .slice(0, 300)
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
  missed.add(key)
  return []
}

const sentDir = (): string => join(dataDir(), 'sent-pictures')
const idKey = (id: string): string => id.replace(/[^A-Za-z0-9-]/g, '').slice(0, 80)

/** The same for the same words on every run (FNV-1a). */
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

// ---------------------------------------------------------------------------
// Following conversations that go on outside Aries: the
// stamps of their records, the renderer decides.

const paths = new Map<string, { path: string | null; at: number }>()

function recordOf(provider: string, cwd: string, session: string): string | null {
  const known = paths.get(session)
  if (known && (known.path || Date.now() - known.at < 60_000)) return known.path
  let found: string | null = null
  if (provider === 'claude') {
    for (const root of roots('claude')) {
      const path = join(root, claudeFolder(cwd), `${session}.jsonl`)
      if (existsSync(path)) {
        found = path
        break
      }
    }
  } else if (provider === 'codex') {
    const wanted = `${session}.jsonl`
    found =
      roots('codex')
        .flatMap((r) => records(r))
        .find((f) => f.path.endsWith(wanted))?.path ?? null
  }
  paths.set(session, { path: found, at: Date.now() })
  return found
}

export function registerTimeline(): void {
  protocol.handle(FILE_SCHEME, async (request) => {
    // `aries-file://local/<path>`: a file on this Mac.
    const url = new URL(request.url)
    const path = decodeURIComponent(url.pathname)
    // Read by the page's own `fetch` too (a text file's preview, a file attached to a message), from
    // another origin than the page's (the dev server, the built page's `file://`): allowed.
    const file = await net.fetch(`file://${encodeURI(path).replace(/#/g, '%23').replace(/\?/g, '%3F')}`)
    const headers = new Headers(file.headers)
    headers.set('Access-Control-Allow-Origin', '*')
    headers.set('Accept-Ranges', 'bytes')
    // A video or a sound seeks by asking for a range of the file: that part, else it plays only from the start.
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range') ?? '')
    if (file.ok && range) {
      void file.body?.cancel()
      const size = statSync(path).size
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
    return new Response(file.body, { status: file.status, statusText: file.statusText, headers })
  })
  ipcMain.handle('files:stat', (_event, list: unknown) => (Array.isArray(list) ? list.map((p) => stat(String(p))) : []))
  ipcMain.handle('shell:openPath', async (_event, path: unknown) => {
    if (typeof path !== 'string' || !(path.startsWith('/') || path.startsWith('~/'))) return 'Not a path'
    return shell.openPath(expand(path))
  })
  ipcMain.handle('pictures:find', async (_event, cwd: unknown, messageId: unknown, text: unknown) => {
    const [c, id, t] = [String(cwd ?? ''), String(messageId ?? ''), String(text ?? '')]
    const kept = sentPictures(id, t)
    if (kept.length) return kept
    // The test harness runs on a throwaway home: the agents' records there are its own.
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
  ipcMain.handle('follow:stamps', (_event, list: unknown) => {
    if (!Array.isArray(list)) return []
    return list.map((w: { provider?: string; cwd?: string; session?: string }) => {
      const path = recordOf(String(w.provider ?? ''), String(w.cwd ?? ''), String(w.session ?? ''))
      if (!path) return null
      try {
        const s = statSync(path)
        return { size: s.size, modified: s.mtimeMs }
      } catch {
        return null
      }
    })
  })
}
