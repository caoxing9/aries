import { beforeEach, describe, expect, it, vi } from 'vitest'

interface FsNode {
  kind: 'dir' | 'file'
  name: string
  uri: string
  size: number
  lastModified: number
  children?: Map<string, FsNode>
  content?: Uint8Array | string
}

const fsRoot = new Map<string, FsNode>()

function normUri(parts: (string | { uri: string })[]): string {
  const segs = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/')
  return segs.replace(/\/+/g, '/').replace(/\/$/, '')
}

function parentUriOf(uri: string): string {
  const i = uri.lastIndexOf('/')
  return i > 0 ? uri.slice(0, i) : ''
}

function nameOfUri(uri: string): string {
  const i = uri.lastIndexOf('/')
  return i >= 0 ? uri.slice(i + 1) : uri
}

const writeSyncSpy = vi.fn()
const writeAsyncSpy = vi.fn()
let openMode: 'stream' | 'disabled' = 'disabled'
let deferredHandleWrites: { uri: string; resolve: () => void; reject: (err: Error) => void }[] | null = null
let failFallbackWrite = false

class MockDirectory {
  readonly uri: string
  constructor(...uris: (string | MockFile | MockDirectory)[]) {
    this.uri = normUri(uris)
  }
  get name() {
    return nameOfUri(this.uri)
  }
  get exists() {
    return fsRoot.get(this.uri)?.kind === 'dir'
  }
  create() {
    const parts = this.uri.split('/').filter(Boolean)
    let cur = ''
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : `/${part}`
      if (!fsRoot.has(cur)) {
        const node: FsNode = {
          kind: 'dir',
          name: part,
          uri: cur,
          size: 0,
          lastModified: Date.now(),
          children: new Map(),
        }
        fsRoot.set(cur, node)
        fsRoot.get(parentUriOf(cur))?.children?.set(part, node)
      }
    }
  }
  list(): (MockDirectory | MockFile)[] {
    const node = fsRoot.get(this.uri)
    if (!node || node.kind !== 'dir' || !node.children) return []
    return [...node.children.values()].map((c) => (c.kind === 'dir' ? new MockDirectory(c.uri) : new MockFile(c.uri)))
  }
  delete() {
    const prefix = `${this.uri}/`
    for (const key of [...fsRoot.keys()]) {
      if (key === this.uri || key.startsWith(prefix)) fsRoot.delete(key)
    }
    fsRoot.get(parentUriOf(this.uri))?.children?.delete(this.name)
  }
}

class MockFile {
  uri: string
  constructor(...uris: (string | MockFile | MockDirectory)[]) {
    this.uri = normUri(uris)
  }
  get parentDirectory() {
    return new MockDirectory(parentUriOf(this.uri))
  }
  get name() {
    return nameOfUri(this.uri)
  }
  get exists() {
    return fsRoot.get(this.uri)?.kind === 'file'
  }
  get size() {
    return fsRoot.get(this.uri)?.size ?? 0
  }
  get lastModified() {
    return fsRoot.get(this.uri)?.lastModified ?? null
  }
  get modificationTime() {
    return fsRoot.get(this.uri)?.lastModified ?? null
  }
  create() {
    const parent = fsRoot.get(parentUriOf(this.uri))
    const node: FsNode = { kind: 'file', name: this.name, uri: this.uri, size: 0, lastModified: Date.now() }
    fsRoot.set(this.uri, node)
    parent?.children?.set(this.name, node)
  }
  open() {
    if (openMode === 'disabled') throw new Error('open unsupported')
    const fileUri = this.uri
    const chunks: Uint8Array[] = []
    let closed = false
    return {
      async writeBytes(chunk: Uint8Array) {
        if (closed) throw new Error('closed')
        const commit = () => {
          chunks.push(chunk)
          const total = chunks.reduce((n, c) => n + c.byteLength, 0)
          const out = new Uint8Array(total)
          let at = 0
          for (const c of chunks) {
            out.set(c, at)
            at += c.byteLength
          }
          const node = fsRoot.get(fileUri)
          if (node) {
            node.content = out
            node.size = out.byteLength
            node.lastModified = Date.now()
          }
        }
        if (deferredHandleWrites) {
          await new Promise<void>((resolve, reject) => {
            deferredHandleWrites!.push({
              uri: fileUri,
              resolve: () => {
                commit()
                resolve()
              },
              reject,
            })
          })
          return
        }
        await Promise.resolve()
        commit()
      },
      close() {
        closed = true
      },
    }
  }
  writeSync(bytes: Uint8Array | string) {
    writeSyncSpy(this.uri, bytes)
  }
  async write(bytes: Uint8Array | string) {
    writeAsyncSpy(this.uri, bytes)
    await Promise.resolve()
    if (failFallbackWrite) throw new Error('write failed')
    const node = fsRoot.get(this.uri)
    if (node) {
      node.content = bytes
      node.size = typeof bytes === 'string' ? bytes.length : bytes.byteLength
      node.lastModified = Date.now()
    }
  }
  async move(dest: MockFile, options?: { overwrite?: boolean }) {
    const srcNode = fsRoot.get(this.uri)
    if (!srcNode) throw new Error('source missing')
    if (!options?.overwrite && fsRoot.has(dest.uri)) throw new Error('destination exists')
    fsRoot.delete(this.uri)
    fsRoot.get(parentUriOf(this.uri))?.children?.delete(this.name)
    const moved: FsNode = {
      ...srcNode,
      name: dest.name,
      uri: dest.uri,
    }
    fsRoot.set(dest.uri, moved)
    fsRoot.get(parentUriOf(dest.uri))?.children?.set(dest.name, moved)
    this.uri = dest.uri
  }
  delete() {
    fsRoot.delete(this.uri)
    fsRoot.get(parentUriOf(this.uri))?.children?.delete(this.name)
  }
}

vi.mock('expo-file-system', () => ({
  Directory: MockDirectory,
  File: MockFile,
  FileMode: { WriteOnly: 'w' },
  Paths: { cache: new MockDirectory('/cache'), document: new MockDirectory('/doc') },
}))
vi.mock('expo-sharing', () => ({ isAvailableAsync: async () => false, shareAsync: async () => {} }))
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/lib/i18n', () => ({ t: (s: string) => s, tf: (s: string) => s }))
vi.mock('@/lib/notice', () => ({ notify: () => {} }))

let binaryListener: ((b: Uint8Array) => void) | null = null
const sentRequests: { type: string; payload: Record<string, unknown> }[] = []
const fakeClient = {
  state: { status: 'open' as const },
  onBinary: (fn: (b: Uint8Array) => void) => {
    binaryListener = fn
  },
  onEvent: () => {},
  onState: () => {},
  send: (type: string, payload: Record<string, unknown>) => {
    sentRequests.push({ type, payload })
  },
}

vi.mock('@/lib/app', () => ({
  session: () => ({ client: fakeClient }),
}))

const { fetchBytes } = await import('./api')
const { cacheCopy, cacheStreamedFile, clearFileCache, MAX_FILE_CACHE_COUNT, pruneFileCache } = await import('./save')
const { cacheUsage, clearCache } = await import('@/features/settings/storage')

function makeFrame(op: number, id: string, body: Uint8Array): Uint8Array {
  const idBytes = new TextEncoder().encode(id)
  const out = new Uint8Array(2 + idBytes.length + body.length)
  out[0] = op
  out[1] = idBytes.length
  out.set(idBytes, 2)
  out.set(body, 2 + idBytes.length)
  return out
}

beforeEach(() => {
  fsRoot.clear()
  new MockDirectory('/cache').create()
  new MockDirectory('/doc').create()
  sentRequests.length = 0
  writeSyncSpy.mockClear()
  writeAsyncSpy.mockClear()
  openMode = 'disabled'
  deferredHandleWrites = null
  failFallbackWrite = false
})

describe('fetchBytes cancellation and assembly', () => {
  it('rejects immediately when AbortSignal is already aborted without sending a request', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(fetchBytes('/repo', 'a.pdf', undefined, undefined, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(sentRequests).toHaveLength(0)
  })

  it('aborts an in-flight download on signal abort and ignores subsequent frames', async () => {
    const controller = new AbortController()
    const onProgress = vi.fn()
    const promise = fetchBytes('/repo', 'video.mp4', onProgress, undefined, controller.signal)
    expect(sentRequests).toHaveLength(1)
    const id = sentRequests[0].payload.requestId as string

    binaryListener?.(makeFrame(0x11, id, new Uint8Array([1, 2, 3])))
    expect(onProgress).toHaveBeenCalledTimes(1)

    controller.abort()
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })

    binaryListener?.(makeFrame(0x11, id, new Uint8Array([4, 5, 6])))
    expect(onProgress).toHaveBeenCalledTimes(1)
  })

  it('assembles chunks into exact bytes on completion', async () => {
    const onProgress = vi.fn()
    const promise = fetchBytes('/repo', 'photo.png', onProgress)
    const id = sentRequests[0].payload.requestId as string

    binaryListener?.(makeFrame(0x11, id, new Uint8Array([10, 20])))
    binaryListener?.(makeFrame(0x11, id, new Uint8Array([30, 40, 50])))
    binaryListener?.(makeFrame(0x12, id, new Uint8Array()))

    const bytes = await promise
    expect([...bytes]).toEqual([10, 20, 30, 40, 50])
  })

  it('preallocates buffer when header frame provides size and fast-paths single chunk', async () => {
    const promise = fetchBytes('/repo', 'known.bin')
    const id = sentRequests[0].payload.requestId as string
    const metaBytes = new TextEncoder().encode(JSON.stringify({ size: 5 }))
    const headerBody = new Uint8Array(2 + metaBytes.length)
    headerBody[0] = (metaBytes.length >> 8) & 0xff
    headerBody[1] = metaBytes.length & 0xff
    headerBody.set(metaBytes, 2)

    binaryListener?.(makeFrame(0x10, id, headerBody))
    binaryListener?.(makeFrame(0x11, id, new Uint8Array([1, 2])))
    binaryListener?.(makeFrame(0x11, id, new Uint8Array([3, 4, 5])))
    binaryListener?.(makeFrame(0x12, id, new Uint8Array()))
    expect([...(await promise)]).toEqual([1, 2, 3, 4, 5])

    const singlePromise = fetchBytes('/repo', 'single.bin')
    const singleId = sentRequests[1].payload.requestId as string
    binaryListener?.(makeFrame(0x11, singleId, new Uint8Array([7, 8, 9])))
    binaryListener?.(makeFrame(0x12, singleId, new Uint8Array()))
    expect([...(await singlePromise)]).toEqual([7, 8, 9])
  })
})

describe('file preview cache async write, LRU pruning, and storage integration', () => {
  it('writes asynchronously via file.write and never calls blocking writeSync', async () => {
    const file = await cacheCopy('/repo', 'docs/report.pdf', new Uint8Array([1, 2, 3, 4]))
    expect(writeSyncSpy).not.toHaveBeenCalled()
    expect(writeAsyncSpy).toHaveBeenCalledTimes(1)
    expect(file.exists).toBe(true)
    expect(file.size).toBe(4)
  })

  it('evicts oldest files in aries-files when exceeding MAX_FILE_CACHE_COUNT', async () => {
    const created: string[] = []
    for (let i = 0; i < MAX_FILE_CACHE_COUNT + 4; i++) {
      const f = await cacheCopy('/repo', `file-${i}.png`, new Uint8Array(10))
      const node = fsRoot.get(f.uri)
      if (node) node.lastModified = 1000 + i
      created.push(f.uri)
    }
    await pruneFileCache(created.at(-1))

    for (let i = 0; i < 4; i++) expect(fsRoot.has(created[i])).toBe(false)
    for (let i = 4; i < created.length; i++) expect(fsRoot.has(created[i])).toBe(true)
  })

  it('includes aries-files in Settings › Storage cacheUsage and clears it in clearCache', async () => {
    const offlineDir = new MockDirectory('/cache', 'aries')
    offlineDir.create()
    const offlineFile = new MockFile(offlineDir, 'h-1.json')
    offlineFile.create()
    await offlineFile.write('12345')

    await cacheCopy('/repo', 'big.pdf', new Uint8Array(200))

    const before = await cacheUsage()
    expect(before).toEqual({ count: 2, bytes: 205 })

    await clearCache()
    const after = await cacheUsage()
    expect(after).toEqual({ count: 0, bytes: 0 })
    clearFileCache()
  })

  it('isolates concurrent retry downloads via unique temp files so an aborted transfer never deletes a retry file', async () => {
    openMode = 'stream'
    deferredHandleWrites = []

    const abort1 = new AbortController()
    const first = cacheStreamedFile('/repo', 'docs/spec.pdf', undefined, undefined, abort1.signal)
    expect(sentRequests).toHaveLength(1)
    const id1 = sentRequests[0].payload.requestId as string

    binaryListener?.(makeFrame(0x11, id1, new Uint8Array([1, 2, 3])))
    await Promise.resolve()
    expect(deferredHandleWrites).toHaveLength(1)

    abort1.abort()

    const second = cacheStreamedFile('/repo', 'docs/spec.pdf')
    expect(sentRequests).toHaveLength(2)
    const id2 = sentRequests[1].payload.requestId as string

    binaryListener?.(makeFrame(0x11, id2, new Uint8Array([9, 8, 7, 6])))
    await Promise.resolve()
    expect(deferredHandleWrites).toHaveLength(2)
    expect(deferredHandleWrites[0].uri).not.toBe(deferredHandleWrites[1].uri)

    deferredHandleWrites[1].resolve()
    binaryListener?.(makeFrame(0x12, id2, new Uint8Array()))
    const saved = await second

    deferredHandleWrites[0].resolve()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })

    expect(saved.exists).toBe(true)
    expect(fsRoot.get(saved.uri)?.content).toEqual(new Uint8Array([9, 8, 7, 6]))
    expect([...fsRoot.keys()].some((k) => k.includes('.tmp-'))).toBe(false)
  })

  it('cleans up temp files and preserves existing target when !handle fallback write fails', async () => {
    openMode = 'disabled'
    const existing = await cacheCopy('/repo', 'docs/keep.pdf', new Uint8Array([4, 5]))
    expect(existing.exists).toBe(true)

    failFallbackWrite = true
    const failed = cacheStreamedFile('/repo', 'docs/keep.pdf')
    const id = sentRequests[0].payload.requestId as string
    binaryListener?.(makeFrame(0x11, id, new Uint8Array([9, 9])))
    binaryListener?.(makeFrame(0x12, id, new Uint8Array()))

    await expect(failed).rejects.toThrow('write failed')
    expect(existing.exists).toBe(true)
    expect(fsRoot.get(existing.uri)?.content).toEqual(new Uint8Array([4, 5]))
    expect([...fsRoot.keys()].some((k) => k.includes('.tmp-'))).toBe(false)
  })

  it('skips active in-flight temp files during pruneFileCache', async () => {
    openMode = 'stream'
    deferredHandleWrites = []
    for (let i = 0; i < MAX_FILE_CACHE_COUNT + 2; i++) {
      const f = await cacheCopy('/repo', `old-${i}.png`, new Uint8Array(10))
      const node = fsRoot.get(f.uri)
      if (node) node.lastModified = 1000 + i
    }

    const abort = new AbortController()
    const inflight = cacheStreamedFile('/repo', 'active.pdf', undefined, undefined, abort.signal)
    const id = sentRequests[0].payload.requestId as string
    binaryListener?.(makeFrame(0x11, id, new Uint8Array([1, 2])))
    await Promise.resolve()
    const tempUri = deferredHandleWrites[0].uri
    const tempNode = fsRoot.get(tempUri)
    if (tempNode) tempNode.lastModified = 1

    await pruneFileCache()
    expect(fsRoot.has(tempUri)).toBe(true)

    abort.abort()
    deferredHandleWrites[0].resolve()
    await expect(inflight).rejects.toMatchObject({ name: 'AbortError' })
    expect(fsRoot.has(tempUri)).toBe(false)
  })
})
