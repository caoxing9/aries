// A workspace's files as the service lists and reads them
// (`file_explorer_request`): a folder's entries; a file's text (at most
// 2 MB); a file's bytes, whole, sent as binary frames under the request's
// id (a PDF, a picture, a video, a download). As the Mac app's
// `features/terminal/files.ts` and `frames.ts`.

import type { ServiceClient } from '@aries/core/client'
import { uuid } from '@aries/core/session'
import { t } from '@/lib/i18n'
import { session } from '@/lib/app'

type Json = Record<string, unknown>

export const ROOT = '.'

export interface Entry {
  name: string
  path: string
  isDir: boolean
  size: number
}

/** Left out: Finder's own files. */
const HIDDEN = new Set(['.DS_Store', 'Thumbs.db'])

function client(): ServiceClient {
  const c = session()?.client
  if (!c) throw new Error(t('Not connected to the service'))
  return c
}

export const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

export function dirOf(path: string): string {
  const i = path.lastIndexOf('/')
  return i <= 0 ? '' : path.slice(0, i)
}

function entryOf(v: unknown): Entry | null {
  const e = v as Json
  if (typeof e?.name !== 'string' || typeof e.path !== 'string') return null
  return {
    name: e.name,
    path: e.path.replace(/^\.\//, ''),
    isDir: e.kind === 'directory',
    size: typeof e.size === 'number' ? e.size : 0,
  }
}

/** Folder `dir`'s entries: folders first, then by name as Finder sorts them. */
export async function listDir(cwd: string, dir: string): Promise<Entry[]> {
  const p = await client().request('file_explorer_request', { cwd, path: dir, mode: 'list' })
  const raw = (p.directory as Json | undefined)?.entries
  const entries = (Array.isArray(raw) ? raw : []).map(entryOf).filter((e): e is Entry => !!e && !HIDDEN.has(e.name))
  entries.sort(
    (a, b) =>
      Number(b.isDir) - Number(a.isDir) ||
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
  )
  return entries
}

export interface TextFile {
  /** `null`: not text (binary, or another encoding). */
  text: string | null
  size: number
}

/**
 * `by`: a conversation whose artifact the file is (`cwd` its folder, `path` its name), for a file that may be in no
 * workspace: the service reads it when it is among what that conversation made.
 */
const asked = (by?: string): Json => (by ? { artifactOf: by } : {})

/** The file's text, read up to 2 MB. */
export async function readText(cwd: string, path: string, by?: string): Promise<TextFile> {
  const p = await client().request('file_explorer_request', {
    cwd,
    path,
    mode: 'file',
    maxBytes: 2_000_000,
    ...asked(by),
  })
  const f = (p.file as Json | undefined) ?? {}
  return {
    text: f.encoding === 'utf-8' && typeof f.content === 'string' ? f.content : null,
    size: typeof f.size === 'number' ? f.size : 0,
  }
}

// ---------------------------------------------------------------------------
// Kinds

const IMAGES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  heic: 'image/heic',
  heif: 'image/heif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  avif: 'image/avif',
  svg: 'image/svg+xml',
}

const MEDIA: Record<string, string> = {
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/mp4',
  wav: 'audio/wav',
  flac: 'audio/flac',
  aif: 'audio/aiff',
  aiff: 'audio/aiff',
}

const extOf = (path: string): string => {
  const name = nameOf(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/**
 * How a file is shown: `image` (drawn; an SVG in a web view), `page` (a PDF,
 * a video or a sound, in a web view), `markdown`, or `text` (read as text,
 * shown when it is).
 */
export type Kind = 'image' | 'svg' | 'page' | 'markdown' | 'text'

export function kindOf(path: string): Kind {
  const ext = extOf(path)
  if (ext === 'svg') return 'svg'
  if (IMAGES[ext]) return 'image'
  if (MEDIA[ext]) return 'page'
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'markdown'
  return 'text'
}

export const mimeOf = (path: string): string => IMAGES[extOf(path)] ?? MEDIA[extOf(path)] ?? 'application/octet-stream'

// ---------------------------------------------------------------------------
// Bytes, as binary frames: `[op][id length][id][body]`, begin (0x10, its
// metadata), a chunk (0x11), end (0x12).

const isFileFrame = (b: Uint8Array): boolean => b.length >= 2 && b[0] >= 0x10 && b[0] <= 0x12

/** An id's bytes (ASCII: a UUID) as text. */
function ascii(b: Uint8Array): string {
  let s = ''
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i])
  return s
}

interface Pending {
  chunks: Uint8Array[]
  received: number
  resolve: (b: Uint8Array) => void
  reject: (e: Error) => void
  onProgress?: (received: number, size?: number) => void
  size?: number
  timer?: ReturnType<typeof setTimeout>
  cleanup?: () => void
}

const pending = new Map<string, Pending>()
/** Past this long without a frame, a download has failed. */
const SILENCE_MS = 60_000

function abortError(): Error {
  const err = new Error(t('Download canceled'))
  err.name = 'AbortError'
  return err
}

function fail(id: string, error: Error): void {
  const d = pending.get(id)
  if (!d) return
  pending.delete(id)
  if (d.timer !== undefined) clearTimeout(d.timer)
  d.cleanup?.()
  d.chunks.length = 0
  d.reject(error)
}

function arm(id: string, d: Pending): void {
  if (d.timer !== undefined) clearTimeout(d.timer)
  d.timer = setTimeout(() => fail(id, new Error(t('The computer stopped sending the file'))), SILENCE_MS)
}

function take(bytes: Uint8Array): void {
  if (!isFileFrame(bytes)) return
  const length = bytes[1]
  if (bytes.length < 2 + length) return
  const id = ascii(bytes.subarray(2, 2 + length))
  const d = pending.get(id)
  if (!d) return
  const body = bytes.subarray(2 + length)
  arm(id, d)
  if (bytes[0] === 0x10) {
    const metaLength = body.length >= 2 ? (body[0] << 8) | body[1] : 0
    try {
      const meta = JSON.parse(new TextDecoder().decode(body.subarray(2, 2 + metaLength))) as Json
      if (typeof meta.size === 'number') d.size = meta.size
    } catch {}
    d.onProgress?.(0, d.size)
  } else if (bytes[0] === 0x11) {
    d.chunks.push(body.slice())
    d.received += body.length
    d.onProgress?.(d.received, d.size)
  } else {
    pending.delete(id)
    if (d.timer !== undefined) clearTimeout(d.timer)
    d.cleanup?.()
    const out = new Uint8Array(d.received)
    let at = 0
    for (const c of d.chunks) {
      out.set(c, at)
      at += c.length
    }
    d.chunks.length = 0
    d.resolve(out)
  }
}

/** The clients listened to, once each. */
const heard = new WeakSet<ServiceClient>()

function listen(c: ServiceClient): void {
  if (heard.has(c)) return
  heard.add(c)
  c.onBinary(take)
  // A download the service refused is answered with an error, not frames.
  c.onEvent((type, p) => {
    if (type === 'rpc_error' && typeof p.requestId === 'string' && pending.has(p.requestId)) {
      fail(p.requestId, new Error(typeof p.error === 'string' ? p.error : t('The file could not be read')))
    }
  })
  c.onState((state) => {
    if (state.status !== 'open')
      for (const id of [...pending.keys()]) fail(id, new Error(t('The connection to the service closed')))
  })
}

/** The file's bytes, whole (up to 64 MB). */
export function fetchBytes(
  cwd: string,
  path: string,
  onProgress?: (received: number, size?: number) => void,
  by?: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) return Promise.reject(abortError())
  let c: ServiceClient
  try {
    c = client()
  } catch (error) {
    return Promise.reject(error)
  }
  if (c.state.status !== 'open') return Promise.reject(new Error(t('Not connected to the service')))
  listen(c)
  const requestId = uuid()
  const done = new Promise<Uint8Array>((resolve, reject) => {
    const d: Pending = { chunks: [], received: 0, resolve, reject, onProgress }
    if (signal) {
      const onAbort = () => fail(requestId, abortError())
      signal.addEventListener('abort', onAbort, { once: true })
      d.cleanup = () => signal.removeEventListener('abort', onAbort)
    }
    pending.set(requestId, d)
    arm(requestId, d)
  })
  c.send('file_explorer_request', { cwd, path, mode: 'file', acceptBinary: true, requestId, ...asked(by) })
  return done
}
