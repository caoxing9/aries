import { beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Mock expo-file-system with an in-memory directory tree to test async writes,
// LRU cache pruning, and Settings › Storage recursive usage + clear.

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
  readonly uri: string
  constructor(...uris: (string | MockFile | MockDirectory)[]) {
    this.uri = normUri(uris)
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
  writeSync(bytes: Uint8Array | string) {
    writeSyncSpy(this.uri, bytes)
  }
  async write(bytes: Uint8Array | string) {
    writeAsyncSpy(this.uri, bytes)
    await Promise.resolve()
    const node = fsRoot.get(this.uri)
    if (node) {
      node.content = bytes
      node.size = typeof bytes === 'string' ? bytes.length : bytes.byteLength
      node.lastModified = Date.now()
    }
  }
  delete() {
    fsRoot.delete(this.uri)
    fsRoot.get(parentUriOf(this.uri))?.children?.delete(this.name)
  }
}

vi.mock('expo-file-system', () => ({
  Directory: MockDirectory,
  File: MockFile,
  Paths: { cache: new MockDirectory('/cache'), document: new MockDirectory('/doc') },
}))
vi.mock('expo-sharing', () => ({ isAvailableAsync: async () => false, shareAsync: async () => {} }))
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@/lib/i18n', () => ({ t: (s: string) => s, tf: (s: string) => s }))
vi.mock('@/lib/notice', () => ({ notify: () => {} }))

// Fake ServiceClient for testing `fetchBytes` binary frames & AbortSignal cancellation.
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
const { cacheCopy, clearFileCache, MAX_FILE_CACHE_COUNT, pruneFileCache } = await import('./save')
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

    // Subsequent chunks arriving for the aborted transfer must be ignored.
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
    pruneFileCache(created.at(-1))

    // Oldest 4 files evicted; newest MAX_FILE_CACHE_COUNT retained.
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
})
