import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emptySession } from '@aries/core/session'

const files = new Map<string, string>()
const textSyncSpy = vi.fn()
const textAsyncSpy = vi.fn()
const writeAsyncSpy = vi.fn()
const moveSpy = vi.fn()
let deferredWrites: { uri: string; resolve: () => void; reject: (err: Error) => void }[] | null = null

class MockDir {
  readonly uri: string
  exists = true
  constructor(...parts: (string | MockDir)[]) {
    this.uri = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/')
  }
  create() {
    this.exists = true
  }
  delete() {
    const prefix = `${this.uri}/`
    for (const k of [...files.keys()]) {
      if (k === this.uri || k.startsWith(prefix)) files.delete(k)
    }
  }
}

class MockFile {
  uri: string
  constructor(dir: MockDir, name: string) {
    this.uri = `${dir.uri}/${name}`
  }
  get exists() {
    return files.has(this.uri)
  }
  textSync() {
    textSyncSpy(this.uri)
    return files.get(this.uri) ?? ''
  }
  async text() {
    textAsyncSpy(this.uri)
    return files.get(this.uri) ?? ''
  }
  async write(content: string) {
    writeAsyncSpy(this.uri, content)
    if (deferredWrites) {
      await new Promise<void>((resolve, reject) => {
        deferredWrites!.push({
          uri: this.uri,
          resolve: () => {
            files.set(this.uri, content)
            resolve()
          },
          reject,
        })
      })
      return
    }
    files.set(this.uri, content)
  }
  async move(dest: MockFile, options?: { overwrite?: boolean }) {
    moveSpy(this.uri, dest.uri, options)
    if (!options?.overwrite && files.has(dest.uri)) throw new Error('Destination exists')
    const data = files.get(this.uri)
    files.delete(this.uri)
    if (data !== undefined) files.set(dest.uri, data)
    this.uri = dest.uri
  }
  delete() {
    files.delete(this.uri)
  }
}

vi.mock('expo-file-system', () => ({
  Directory: MockDir,
  File: MockFile,
  Paths: { cache: new MockDir('file:///cache') },
}))

const { clearCache, mergeHydratedCache, readCache, writeCache } = await import('./cache')

beforeEach(() => {
  files.clear()
  deferredWrites = null
  textSyncSpy.mockClear()
  textAsyncSpy.mockClear()
  writeAsyncSpy.mockClear()
  moveSpy.mockClear()
  vi.useFakeTimers()
})

afterEach(() => {
  deferredWrites = null
  clearCache()
  vi.useRealTimers()
})

describe('async session cache', () => {
  it('reads asynchronously via file.text without calling textSync and writes atomically via temp file', async () => {
    const state = {
      ...emptySession(),
      labelColors: { bug: '#ff0000' },
    }
    writeCache('host-1', state, [], { immediate: true })
    expect(writeAsyncSpy).toHaveBeenCalledTimes(1)
    expect(String(writeAsyncSpy.mock.calls[0][0])).toContain('.tmp-')

    const loaded = await readCache('host-1')
    expect(textSyncSpy).not.toHaveBeenCalled()
    expect(textAsyncSpy).toHaveBeenCalledTimes(1)
    expect(moveSpy).toHaveBeenCalledTimes(1)
    expect(moveSpy.mock.calls[0][2]).toEqual({ overwrite: true })
    expect(loaded?.labelColors).toEqual({ bug: '#ff0000' })
    expect([...files.keys()].some((k) => k.includes('.tmp-'))).toBe(false)
  })

  it('defers non-immediate writes and coalesces superseded snapshots', () => {
    const first = { ...emptySession(), labelColors: { a: '#111111' } }
    const second = { ...emptySession(), labelColors: { b: '#222222' } }

    writeCache('host-2', first, [])
    writeCache('host-2', second, [])
    expect(writeAsyncSpy).not.toHaveBeenCalled()

    vi.advanceTimersByTime(100)
    expect(writeAsyncSpy).toHaveBeenCalledTimes(1)
    expect(JSON.parse(writeAsyncSpy.mock.calls[0][1] as string).labelColors).toEqual({ b: '#222222' })
  })

  it('cancels pending deferred writes when clearCache runs', () => {
    writeCache('host-3', emptySession(), [])
    clearCache()
    vi.advanceTimersByTime(200)
    expect(writeAsyncSpy).not.toHaveBeenCalled()
  })

  it('serializes concurrent writes per host so a slow older write cannot overwrite a newer flush', async () => {
    deferredWrites = []
    const older = { ...emptySession(), labelColors: { v: '#111111' } }
    const newer = { ...emptySession(), labelColors: { v: '#222222' } }

    writeCache('host-race', older, [], { immediate: true })
    expect(deferredWrites).toHaveLength(1)

    writeCache('host-race', newer, [], { immediate: true })
    expect(deferredWrites).toHaveLength(1)

    deferredWrites[0].resolve()
    for (let i = 0; i < 6; i++) await Promise.resolve()
    expect(deferredWrites).toHaveLength(2)

    deferredWrites[1].resolve()
    const loaded = await readCache('host-race')
    expect(loaded?.labelColors).toEqual({ v: '#222222' })
    expect([...files.keys()].some((k) => k.includes('.tmp-'))).toBe(false)
  })

  it('drops in-flight writes and deletes temp files when clearCache runs mid-write', async () => {
    deferredWrites = []
    const state = { ...emptySession(), labelColors: { stale: '#abcdef' } }

    writeCache('host-clear', state, [], { immediate: true })
    expect(deferredWrites).toHaveLength(1)

    clearCache()
    deferredWrites[0].resolve()

    const loaded = await readCache('host-clear')
    expect(loaded).toBeUndefined()
    expect(files.size).toBe(0)
  })

  it('never overwrites live-touched empty slices or timelines during async hydration', () => {
    const cur = {
      ...emptySession(),
      loaded: false,
      timelines: {
        'agent-empty': { items: [], hasOlder: false, loading: false, loadingOlder: false },
      },
    }
    const cached = {
      projects: { p1: { id: 'p1', name: 'Old', rootPath: '/old', kind: 'git' } },
      workspaces: {
        w1: {
          id: 'w1',
          projectId: 'p1',
          projectName: 'Old',
          projectRoot: '/old',
          name: 'Old',
          directory: '/old',
          kind: 'git',
          status: 'idle',
          additions: 0,
          deletions: 0,
          activityAt: '2026-01-01T00:00:00Z',
          pinned: false,
          archiving: false,
          scripts: [],
        },
      },
      agents: {},
      boards: {},
      providers: [{ id: 'claude', label: 'Claude', status: 'ready', enabled: true, models: [], modes: [] }],
      labelColors: { bug: '#ff0000' },
      timelines: {
        'agent-empty': {
          items: [{ kind: 'user' as const, text: 'stale' }],
          hasOlder: false,
          loading: false,
          loadingOlder: false,
        },
        'agent-evicted': {
          items: [{ kind: 'user' as const, text: 'evicted' }],
          hasOlder: false,
          loading: false,
          loadingOlder: false,
        },
        'agent-untouched': {
          items: [{ kind: 'user' as const, text: 'cached' }],
          hasOlder: false,
          loading: false,
          loadingOlder: false,
        },
      },
    }

    const patch = mergeHydratedCache(
      cur,
      cached,
      {
        projects: true,
        workspaces: false,
        agents: true,
        boards: false,
        providers: true,
        labelColors: false,
      },
      new Set(['agent-empty', 'agent-evicted']),
    )

    expect(patch?.projects).toBeUndefined()
    expect(patch?.providers).toBeUndefined()
    expect(patch?.workspaces).toEqual(cached.workspaces)
    expect(patch?.labelColors).toEqual({ bug: '#ff0000' })
    expect(patch?.timelines?.['agent-empty']).toEqual(cur.timelines['agent-empty'])
    expect(patch?.timelines?.['agent-evicted']).toBeUndefined()
    expect(patch?.timelines?.['agent-untouched']).toEqual(cached.timelines['agent-untouched'])
  })
})
