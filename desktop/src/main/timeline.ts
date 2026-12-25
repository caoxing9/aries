import { isUtf8 } from 'node:buffer'
import { createReadStream } from 'node:fs'
import { access, open, stat as fsStat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { ipcMain, protocol, shell } from 'electron'
import {
  addBoundedSet,
  agentRoots,
  claudeFolder,
  findCodexSession,
  findInRecords,
  keep as keepSentPictures,
  of as sentPicturesOf,
  setBoundedMap,
  textKey,
} from './bridge/pictures'

export { addBoundedSet, claudeFolder, setBoundedMap, textKey }

export const FILE_SCHEME = 'aries-file'

const PEEK_BYTES = 32 * 1024
const MAX_SNIFF_BYTES = 512 * 1024
const STREAM_CHUNK = 64 * 1024
const MAX_PATHS = 500
const NEGATIVE_PATH_TTL_MS = 5000

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xhtml': 'application/xhtml+xml',
  '.vtt': 'text/vtt',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.json': 'application/json',
  '.map': 'application/json',
  '.xml': 'application/xml',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain',
  '.md': 'text/plain',
  '.markdown': 'text/plain',
  '.log': 'text/plain',
  '.csv': 'text/plain',
  '.tsv': 'text/plain',
  '.yaml': 'text/plain',
  '.yml': 'text/plain',
  '.toml': 'text/plain',
  '.ini': 'text/plain',
  '.conf': 'text/plain',
  '.sh': 'text/plain',
  '.bash': 'text/plain',
  '.zsh': 'text/plain',
  '.ts': 'text/plain',
  '.tsx': 'text/plain',
  '.jsx': 'text/plain',
  '.py': 'text/plain',
  '.rs': 'text/plain',
  '.go': 'text/plain',
  '.java': 'text/plain',
  '.c': 'text/plain',
  '.h': 'text/plain',
  '.cpp': 'text/plain',
  '.hpp': 'text/plain',
  '.swift': 'text/plain',
  '.kt': 'text/plain',
  '.rb': 'text/plain',
  '.php': 'text/plain',
  '.sql': 'text/plain',
  '.graphql': 'text/plain',
  '.png': 'image/png',
  '.apng': 'image/apng',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
}

function mimeOf(path: string): string {
  return MIME_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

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
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return null
}

function firstNonAscii(bytes: Uint8Array): number {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] >= 0x80) return i
  }
  return -1
}

function trimIncompleteUtf8(bytes: Uint8Array): Uint8Array {
  const len = bytes.length
  if (len === 0 || bytes[len - 1] < 0x80) return bytes
  let i = len - 1
  const min = Math.max(0, len - 4)
  while (i > min && (bytes[i] & 0xc0) === 0x80) i--
  const lead = bytes[i]
  const need =
    lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0
  return need > 0 && len - i < need ? bytes.subarray(0, i) : bytes
}

function readsAsUtf8(bytes: Uint8Array): boolean {
  if (isUtf8(bytes)) return true
  const text = new TextDecoder().decode(bytes)
  let broken = 0
  let whole = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0xfffd) {
      broken++
    } else if (code > 0x7f) {
      whole++
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) i++
      }
    }
  }
  return whole > broken * 4
}

export function textType(type: string, bytes: Uint8Array): string {
  const kind = /^text\/(?:html|plain)(?=\s*(?:;|$))/i.exec(type)?.[0]
  if (!kind || /charset=/i.test(type)) return type
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) return type
  const limit =
    bytes.length > PEEK_BYTES && firstNonAscii(bytes.subarray(0, PEEK_BYTES)) < 0 ? MAX_SNIFF_BYTES : PEEK_BYTES
  const sample = bytes.length > limit ? trimIncompleteUtf8(bytes.subarray(0, limit)) : bytes
  const head = Buffer.from(sample).toString('latin1')
  if (/html$/i.test(kind) && /<meta\s[^>]*charset\s*=/i.test(head)) return type
  return readsAsUtf8(sample) ? `${kind}; charset=utf-8` : type
}

export function urlFilePath(pathname: string, platform: NodeJS.Platform = process.platform): string {
  const decoded = decodeURIComponent(pathname)
  if (platform === 'win32' && /^\/[A-Za-z]:/.test(decoded)) return decoded.slice(1)
  return decoded
}

function referrerDir(referrer: string): string | null {
  try {
    const url = new URL(referrer)
    if (url.protocol !== `${FILE_SCHEME}:`) return null
    const path = urlFilePath(url.pathname)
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

const paths = new Map<string, { path: string | null; at: number }>()

export function resetTimelineCaches(): void {
  paths.clear()
}

export async function recordOf(provider: string, cwd: string, session: string): Promise<string | null> {
  const known = paths.get(session)
  if (known && (known.path || Date.now() - known.at < NEGATIVE_PATH_TTL_MS)) {
    setBoundedMap(paths, session, known, MAX_PATHS)
    return known.path
  }
  let found: string | null = null
  if (provider === 'claude') {
    for (const root of await agentRoots('claude')) {
      const path = join(root, claudeFolder(cwd), `${session}.jsonl`)
      if (await pathExists(path)) {
        found = path
        break
      }
    }
  } else if (provider === 'codex') {
    found = await findCodexSession(session)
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
    paths.delete(session)
    return null
  }
}

export async function serveFile(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const requested = urlFilePath(url.pathname)
  let path = requested
  let info = await fsStat(path).catch(() => null)
  if (!info) {
    const from = referrerDir(request.referrer)
    const found = await rootRelative(requested, from ? [from, ...pageDirs] : pageDirs, pathExists, homedir())
    if (found) {
      path = found
      info = await fsStat(path).catch(() => null)
    }
  }
  const headers = new Headers({
    'Access-Control-Allow-Origin': '*',
    'Accept-Ranges': 'bytes',
  })
  if (!info || !info.isFile()) return new Response(null, { status: 404, headers })
  if (/\.html?$/i.test(path)) rememberPageDir(dirname(path))

  const size = info.size
  const rawType = mimeOf(path)
  headers.set('Content-Type', rawType)

  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range') ?? '')
  if (range && (range[1] || range[2])) {
    if (size === 0) {
      headers.set('Content-Range', 'bytes */0')
      return new Response(null, { status: 416, headers })
    }
    let start: number
    let end: number
    if (range[1]) {
      start = Number(range[1])
      end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
    } else {
      const suffix = Number(range[2])
      if (!suffix) {
        headers.set('Content-Range', `bytes */${size}`)
        return new Response(null, { status: 416, headers })
      }
      start = Math.max(0, size - suffix)
      end = size - 1
    }
    if (start >= size || start > end) {
      headers.set('Content-Range', `bytes */${size}`)
      return new Response(null, { status: 416, headers })
    }
    headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
    headers.set('Content-Length', String(end - start + 1))
    if (request.method === 'HEAD') return new Response(null, { status: 206, headers })
    const body = Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream
    return new Response(body, { status: 206, headers })
  }

  headers.set('Content-Length', String(size))

  if (/^text\/(html|plain)\b/i.test(rawType)) {
    const handle = await open(path, 'r')
    let closed = false
    const closeHandle = async () => {
      if (closed) return
      closed = true
      await handle.close().catch(() => {})
    }
    try {
      const peekLen = Math.min(size, PEEK_BYTES)
      const peekBuf = Buffer.allocUnsafe(peekLen)
      let readTotal = 0
      while (readTotal < peekLen) {
        const { bytesRead } = await handle.read(peekBuf, readTotal, peekLen - readTotal, readTotal)
        if (bytesRead <= 0) break
        readTotal += bytesRead
      }
      const peek = peekBuf.subarray(0, readTotal)
      const sample = readTotal < size ? trimIncompleteUtf8(peek) : peek
      const isHtml = /^text\/html\b/i.test(rawType)
      let contentType = textType(rawType, sample)
      if (contentType !== rawType && readTotal < size && firstNonAscii(peek) < 0) {
        const scanLimit = Math.min(size, MAX_SNIFF_BYTES)
        const scanBuf = Buffer.allocUnsafe(Math.min(STREAM_CHUNK, scanLimit - readTotal))
        let scanPos = readTotal
        let tail = isHtml ? Buffer.from(peek.subarray(Math.max(0, peek.length - 128))).toString('latin1') : ''
        while (scanPos < scanLimit) {
          const chunkStart = scanPos
          const toRead = Math.min(scanBuf.length, scanLimit - scanPos)
          const { bytesRead } = await handle.read(scanBuf, 0, toRead, scanPos)
          if (bytesRead <= 0) break
          scanPos += bytesRead
          const chunk = scanBuf.subarray(0, bytesRead)
          if (isHtml) {
            const text = tail + chunk.toString('latin1')
            if (/<meta\s[^>]*charset\s*=/i.test(text)) {
              contentType = rawType
              break
            }
            tail = text.slice(-128)
          }
          const hi = firstNonAscii(chunk)
          if (hi >= 0) {
            if (chunk.length - hi >= 1024 || scanPos >= size) {
              const slice = chunk.subarray(hi)
              const check = scanPos < size ? trimIncompleteUtf8(slice) : slice
              if (!readsAsUtf8(check)) contentType = rawType
            } else {
              const highOffset = chunkStart + hi
              const winLen = Math.min(PEEK_BYTES, size - highOffset)
              const winBuf = Buffer.allocUnsafe(winLen)
              let got = 0
              while (got < winLen) {
                const res = await handle.read(winBuf, got, winLen - got, highOffset + got)
                if (res.bytesRead <= 0) break
                got += res.bytesRead
              }
              const slice = winBuf.subarray(0, got)
              const check = highOffset + got < size ? trimIncompleteUtf8(slice) : slice
              if (!readsAsUtf8(check)) contentType = rawType
            }
            break
          }
        }
      }
      headers.set('Content-Type', contentType)
      if (request.method === 'HEAD') {
        await closeHandle()
        return new Response(null, { status: 200, headers })
      }
      if (readTotal >= size) {
        await closeHandle()
        return new Response(peek, { status: 200, headers })
      }
      let sentPeek = false
      let offset = readTotal
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!sentPeek) {
            sentPeek = true
            controller.enqueue(peek)
            return
          }
          try {
            const chunk = Buffer.allocUnsafe(Math.min(STREAM_CHUNK, Math.max(1, size - offset)))
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset)
            if (bytesRead <= 0) {
              await closeHandle()
              controller.close()
              return
            }
            offset += bytesRead
            controller.enqueue(chunk.subarray(0, bytesRead))
            if (offset >= size) {
              await closeHandle()
              controller.close()
            }
          } catch (error) {
            await closeHandle()
            controller.error(error)
          }
        },
        async cancel() {
          await closeHandle()
        },
      })
      return new Response(body, { status: 200, headers })
    } catch (error) {
      await closeHandle()
      throw error
    }
  }

  if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
  const body = Readable.toWeb(createReadStream(path)) as ReadableStream
  return new Response(body, { status: 200, headers })
}

export function registerTimeline(): void {
  protocol.handle(FILE_SCHEME, (request) => serveFile(request))
  ipcMain.handle('files:stat', async (_event, list: unknown) =>
    Array.isArray(list) ? Promise.all(list.map((p) => stat(String(p)))) : [],
  )
  ipcMain.handle('shell:openPath', async (_event, path: unknown) => {
    if (typeof path !== 'string' || !(path.startsWith('/') || path.startsWith('~/'))) return 'Not a path'
    return shell.openPath(expand(path))
  })
  ipcMain.handle('pictures:find', async (_event, cwd: unknown, messageId: unknown, text: unknown) => {
    const [c, id, t] = [String(cwd ?? ''), String(messageId ?? ''), String(text ?? '')]
    const kept = await sentPicturesOf(id, t)
    if (kept.length) return kept
    return findInRecords(c, id, t)
  })
  ipcMain.handle('pictures:keep', async (_event, messageId: unknown, text: unknown, pictures: unknown) => {
    if (typeof messageId !== 'string' || !Array.isArray(pictures)) return
    await keepSentPictures(
      messageId,
      String(text ?? ''),
      pictures.filter((p): p is string => typeof p === 'string'),
    )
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
