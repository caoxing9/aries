import { File, FileMode, type FileHandle } from 'expo-file-system'
import type { ServiceClient } from '@aries/core/client'
import { directoryEntriesOf, type FileEntry } from '@aries/core/files'
import { uuid } from '@aries/core/session'
import { t } from '@/lib/i18n'
import { session } from '@/lib/app'

type Json = Record<string, unknown>

export const ROOT = '.'

export type Entry = FileEntry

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

export async function listDir(cwd: string, dir: string): Promise<Entry[]> {
  const p = await client().request('file_explorer_request', { cwd, path: dir, mode: 'list' })
  const raw = (p.directory as Json | undefined)?.entries
  return directoryEntriesOf(raw)
}

export interface TextFile {
  text: string | null
  size: number
}

const asked = (by?: string): Json => (by ? { artifactOf: by } : {})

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

const isFileFrame = (b: Uint8Array): boolean => b.length >= 2 && b[0] >= 0x10 && b[0] <= 0x12

function ascii(b: Uint8Array): string {
  let s = ''
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i])
  return s
}

const MAX_PREALLOC_BYTES = 64 * 1024 * 1024

interface Pending {
  chunks: Uint8Array[]
  buffer?: Uint8Array
  received: number
  onChunk?: (chunk: Uint8Array) => void
  finish?: () => Promise<void>
  resolve: (b: Uint8Array) => void
  reject: (e: Error) => void
  onProgress?: (received: number, size?: number) => void
  size?: number
  timer?: ReturnType<typeof setTimeout>
  cleanup?: () => void
}

const pending = new Map<string, Pending>()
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
  d.buffer = undefined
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
      if (typeof meta.size === 'number') {
        d.size = meta.size
        if (!d.onChunk && meta.size > 0 && meta.size <= MAX_PREALLOC_BYTES && d.received === 0 && !d.chunks.length) {
          d.buffer = new Uint8Array(meta.size)
        }
      }
    } catch {}
    d.onProgress?.(0, d.size)
  } else if (bytes[0] === 0x11) {
    if (d.onChunk) {
      d.onChunk(body.slice())
    } else if (d.buffer && d.received + body.length <= d.buffer.byteLength) {
      d.buffer.set(body, d.received)
    } else {
      if (d.buffer) {
        if (d.received > 0) d.chunks.push(d.buffer.subarray(0, d.received))
        d.buffer = undefined
      }
      d.chunks.push(body.slice())
    }
    d.received += body.length
    d.onProgress?.(d.received, d.size)
  } else {
    pending.delete(id)
    if (d.timer !== undefined) clearTimeout(d.timer)
    d.cleanup?.()
    if (d.finish) {
      void d.finish().then(
        () => d.resolve(new Uint8Array(0)),
        (error: unknown) => d.reject(error instanceof Error ? error : new Error(String(error))),
      )
      return
    }
    if (d.buffer) {
      const out = d.received === d.buffer.byteLength ? d.buffer : d.buffer.subarray(0, d.received)
      d.buffer = undefined
      d.resolve(out)
      return
    }
    if (d.chunks.length === 1) {
      const only = d.chunks[0]
      d.chunks.length = 0
      d.resolve(only)
      return
    }
    const out = new Uint8Array(d.received)
    let at = 0
    for (let i = 0; i < d.chunks.length; i++) {
      const c = d.chunks[i]
      out.set(c, at)
      at += c.length
      d.chunks[i] = undefined as unknown as Uint8Array
    }
    d.chunks.length = 0
    d.resolve(out)
  }
}

const heard = new WeakSet<ServiceClient>()

function listen(c: ServiceClient): void {
  if (heard.has(c)) return
  heard.add(c)
  c.onBinary(take)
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

function startTransfer(
  cwd: string,
  path: string,
  options: {
    onProgress?: (received: number, size?: number) => void
    by?: string
    signal?: AbortSignal
    onChunk?: (chunk: Uint8Array) => void
    finish?: () => Promise<void>
    onAbortOrFail?: () => void
  },
): Promise<Uint8Array> {
  if (options.signal?.aborted) return Promise.reject(abortError())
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
    const d: Pending = {
      chunks: [],
      received: 0,
      resolve,
      reject: (error) => {
        options.onAbortOrFail?.()
        reject(error)
      },
      onProgress: options.onProgress,
      onChunk: options.onChunk,
      finish: options.finish,
    }
    if (options.signal) {
      const onAbort = () => fail(requestId, abortError())
      options.signal.addEventListener('abort', onAbort, { once: true })
      d.cleanup = () => options.signal?.removeEventListener('abort', onAbort)
    }
    pending.set(requestId, d)
    arm(requestId, d)
  })
  c.send('file_explorer_request', { cwd, path, mode: 'file', acceptBinary: true, requestId, ...asked(options.by) })
  return done
}

export function fetchBytes(
  cwd: string,
  path: string,
  onProgress?: (received: number, size?: number) => void,
  by?: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  return startTransfer(cwd, path, { onProgress, by, signal })
}

const activeTempUris = new Set<string>()

export const isActiveTempFile = (uri: string): boolean => activeTempUris.has(uri)

function deleteFileSafe(file: File): void {
  try {
    if (file.exists) file.delete()
  } catch {}
}

export async function fetchToFile(
  cwd: string,
  path: string,
  target: File,
  onProgress?: (received: number, size?: number) => void,
  by?: string,
  signal?: AbortSignal,
): Promise<File> {
  if (signal?.aborted) throw abortError()
  const parent = target.parentDirectory
  if (!parent.exists) parent.create({ intermediates: true })
  const temp = new File(parent, `.${target.name}.tmp-${uuid()}`)
  const tempUri = temp.uri
  activeTempUris.add(tempUri)
  let handle: FileHandle | null = null
  let closed = false
  let moved = false
  let writeFailed: Error | null = null
  let writeChain = Promise.resolve()
  const closeSafe = () => {
    if (closed) return
    closed = true
    try {
      handle?.close()
    } catch {}
  }
  try {
    temp.create()
    try {
      if (typeof temp.open === 'function') handle = temp.open(FileMode.WriteOnly)
    } catch {
      handle = null
    }
    if (!handle) {
      const bytes = await fetchBytes(cwd, path, onProgress, by, signal)
      await temp.write(bytes)
    } else {
      const opened = handle
      await startTransfer(cwd, path, {
        onProgress,
        by,
        signal,
        onChunk: (chunk) => {
          if (writeFailed) return
          writeChain = writeChain.then(async () => {
            if (closed || writeFailed) return
            try {
              await opened.writeBytes(chunk)
            } catch (error) {
              writeFailed = error instanceof Error ? error : new Error(String(error))
            }
          })
        },
        finish: async () => {
          await writeChain
          closeSafe()
          if (writeFailed) throw writeFailed
        },
        onAbortOrFail: () => {
          void writeChain.finally(closeSafe)
        },
      })
    }
    if (signal?.aborted) throw abortError()
    await temp.move(target, { overwrite: true })
    moved = true
    return target
  } catch (error) {
    await writeChain.catch(() => {})
    closeSafe()
    if (!moved) deleteFileSafe(temp)
    throw error
  } finally {
    activeTempUris.delete(tempUri)
  }
}
