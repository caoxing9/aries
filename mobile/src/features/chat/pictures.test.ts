import { beforeEach, describe, expect, it, vi } from 'vitest'

const storedFiles = new Map<string, { data: string; size: number }>()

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
    for (const k of [...storedFiles.keys()]) {
      if (k === this.uri || k.startsWith(prefix)) storedFiles.delete(k)
    }
  }
}

class MockFile {
  readonly uri: string
  constructor(...parts: (string | MockDir)[]) {
    this.uri = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/')
  }
  get exists() {
    return storedFiles.has(this.uri)
  }
  get size() {
    return storedFiles.get(this.uri)?.size ?? 0
  }
  async write(data: string) {
    storedFiles.set(this.uri, { data, size: data.length })
  }
  delete() {
    storedFiles.delete(this.uri)
  }
}

vi.mock('expo-file-system', () => ({
  Directory: MockDir,
  File: MockFile,
  Paths: { cache: new MockDir('file:///cache') },
}))
vi.mock('@/lib/i18n', () => ({ t: (s: string) => s, tf: (s: string) => s }))
vi.mock('@/lib/notice', () => ({ notify: () => {} }))
vi.mock('@/lib/pictures', () => ({
  keepPictures: () => {},
  usePictures: (sel: (s: { byMessage: Record<string, string[]> }) => unknown) => sel({ byMessage: {} }),
}))
vi.mock('@/lib/app', () => ({ session: () => null }))

const { bindSession } = await import('./store')
const {
  MAX_FETCHED_PICTURES,
  clearFetchedPictures,
  getFetchedPictures,
  persistFetchedPictures,
  pinFetchedPicture,
  recordFetchedPictures,
} = await import('./pictures')

beforeEach(() => {
  storedFiles.clear()
  clearFetchedPictures()
})

describe('fetched remote picture LRU cache', () => {
  it('persists data URIs to disk cache and stores file URIs instead of base64 strings', async () => {
    const persisted = await persistFetchedPictures('msg-disk', ['data:image/jpeg;base64,AAAA'])
    expect(persisted.uris).toEqual(['file:///cache/fetched-pictures/msg-disk-0.jpg'])
    expect(storedFiles.has('file:///cache/fetched-pictures/msg-disk-0.jpg')).toBe(true)

    recordFetchedPictures('msg-disk', persisted.uris, persisted.bytes)
    expect(getFetchedPictures('msg-disk')).toEqual(['file:///cache/fetched-pictures/msg-disk-0.jpg'])

    clearFetchedPictures()
    expect(storedFiles.size).toBe(0)
  })

  it('caps cached entries at MAX_FETCHED_PICTURES and evicts least-recently-used messages and files', async () => {
    for (let i = 0; i < MAX_FETCHED_PICTURES; i++) {
      const persisted = await persistFetchedPictures(`m-${i}`, [`data:image/png;base64,img${i}`])
      recordFetchedPictures(`m-${i}`, persisted.uris, persisted.bytes)
    }
    expect(getFetchedPictures('m-0')).toEqual(['file:///cache/fetched-pictures/m-0-0.png'])

    const newest = await persistFetchedPictures('m-new', ['data:image/png;base64,new'])
    recordFetchedPictures('m-new', newest.uris, newest.bytes)
    expect(getFetchedPictures('m-0')).toEqual(['file:///cache/fetched-pictures/m-0-0.png'])
    expect(getFetchedPictures('m-1')).toBeUndefined()
    expect(storedFiles.has('file:///cache/fetched-pictures/m-1-0.png')).toBe(false)
    expect(getFetchedPictures('m-new')).toEqual(['file:///cache/fetched-pictures/m-new-0.png'])
  })

  it('skips pinned mounted messages during eviction and evicts them once unpinned', async () => {
    const unpins: (() => void)[] = []
    for (let i = 0; i < MAX_FETCHED_PICTURES + 3; i++) {
      unpins.push(pinFetchedPicture(`pin-${i}`))
      const persisted = await persistFetchedPictures(`pin-${i}`, [`data:image/png;base64,img${i}`])
      recordFetchedPictures(`pin-${i}`, persisted.uris, persisted.bytes)
    }

    for (let i = 0; i < MAX_FETCHED_PICTURES + 3; i++) {
      expect(getFetchedPictures(`pin-${i}`)).toEqual([`file:///cache/fetched-pictures/pin-${i}-0.png`])
      expect(storedFiles.has(`file:///cache/fetched-pictures/pin-${i}-0.png`)).toBe(true)
    }

    unpins[0]()
    expect(getFetchedPictures('pin-0')).toBeUndefined()
    expect(storedFiles.has('file:///cache/fetched-pictures/pin-0-0.png')).toBe(false)
    expect(getFetchedPictures('pin-1')).toEqual(['file:///cache/fetched-pictures/pin-1-0.png'])

    for (let i = 1; i < unpins.length; i++) unpins[i]()
    expect(getFetchedPictures('pin-1')).toBeUndefined()
    expect(getFetchedPictures('pin-2')).toBeUndefined()
    expect(getFetchedPictures('pin-3')).toEqual(['file:///cache/fetched-pictures/pin-3-0.png'])
  })

  it('clears cached remote pictures when switching hosts via bindSession', async () => {
    const persisted = await persistFetchedPictures('m-host-a', ['data:image/png;base64,AAA'])
    recordFetchedPictures('m-host-a', persisted.uris, persisted.bytes)
    expect(getFetchedPictures('m-host-a')).toEqual(['file:///cache/fetched-pictures/m-host-a-0.png'])

    bindSession(null)
    expect(getFetchedPictures('m-host-a')).toBeUndefined()
    expect(storedFiles.size).toBe(0)
  })

  it('cleans stale fetched-pictures files left on disk from a prior launch on first persist', async () => {
    vi.resetModules()
    storedFiles.clear()
    storedFiles.set('file:///cache/fetched-pictures/stale-old-0.png', { data: 'stale', size: 5 })

    const fresh = await import('./pictures')
    const persisted = await fresh.persistFetchedPictures('fresh-msg', ['data:image/png;base64,NEW'])
    expect(storedFiles.has('file:///cache/fetched-pictures/stale-old-0.png')).toBe(false)
    expect(storedFiles.has('file:///cache/fetched-pictures/fresh-msg-0.png')).toBe(true)
    expect(persisted.uris).toEqual(['file:///cache/fetched-pictures/fresh-msg-0.png'])
  })
})
