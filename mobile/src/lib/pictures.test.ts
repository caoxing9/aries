import { beforeEach, describe, expect, it, vi } from 'vitest'

let pendingWrites: { resolve: () => void; reject: (e: Error) => void; uri: string }[] = []
let storedFiles: MockFile[] = []
let persistOnWrite = false

class MockDir {
  readonly uri: string
  exists = true
  constructor(...parts: (string | MockDir)[]) {
    this.uri = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/')
  }
  create() {
    this.exists = true
  }
  list() {
    return [...storedFiles]
  }
  delete() {
    storedFiles = []
  }
}

class MockFile {
  readonly uri: string
  readonly name: string
  size: number
  lastModified: number
  constructor(dir: MockDir, name: string, size = 100, lastModified = Date.now()) {
    this.name = name
    this.uri = `${dir.uri}/${name}`
    this.size = size
    this.lastModified = lastModified
  }
  get exists() {
    return storedFiles.some((f) => f.uri === this.uri)
  }
  write() {
    if (persistOnWrite && !storedFiles.some((f) => f.uri === this.uri)) {
      storedFiles.push(this)
    }
    return new Promise<void>((resolve, reject) => {
      pendingWrites.push({
        resolve: () => {
          if (persistOnWrite && !storedFiles.some((f) => f.uri === this.uri)) {
            storedFiles.push(this)
          }
          resolve()
        },
        reject,
        uri: this.uri,
      })
    })
  }
  delete() {
    storedFiles = storedFiles.filter((f) => f.uri !== this.uri)
  }
}

vi.mock('expo-file-system', () => ({
  Directory: MockDir,
  File: MockFile,
  Paths: { document: new MockDir('file:///doc') },
}))

const {
  MAX_SENT_PICTURES,
  MAX_SENT_PICTURE_BYTES,
  clearPictures,
  keepPictures,
  loadPictures,
  picturesDir,
  prunePictures,
  usePictures,
} = await import('./pictures')

beforeEach(() => {
  pendingWrites = []
  storedFiles = []
  persistOnWrite = false
  clearPictures()
})

describe('keepPictures write ordering and error safety', () => {
  it('publishes file URIs into usePictures only after file.write resolves', async () => {
    const done = keepPictures('msg-1', [{ mime: 'image/png', data: 'AAAA' }])
    expect(pendingWrites).toHaveLength(1)
    expect(usePictures.getState().byMessage['msg-1']).toBeUndefined()

    pendingWrites[0].resolve()
    await done
    expect(usePictures.getState().byMessage['msg-1']).toEqual(['file:///doc/sent-pictures/msg-1-0.png'])
  })

  it('catches write rejections cleanly without publishing broken URIs', async () => {
    const done = keepPictures('msg-err', [{ mime: 'image/jpeg', data: 'AAAA' }])
    pendingWrites[0].reject(new Error('disk full'))
    await expect(done).resolves.toBeUndefined()
    expect(usePictures.getState().byMessage['msg-err']).toBeUndefined()
  })

  it('does not resurrect cleared pictures if clearPictures runs mid-write and cleans partial files', async () => {
    persistOnWrite = true
    const done = keepPictures('msg-race', [
      { mime: 'image/png', data: 'AAAA' },
      { mime: 'image/png', data: 'BBBB' },
    ])
    clearPictures()
    pendingWrites[0].resolve()
    pendingWrites[1].resolve()
    await done
    expect(usePictures.getState().byMessage['msg-race']).toBeUndefined()
    expect(storedFiles).toHaveLength(0)
  })

  it('cleans up partial files when one image in a multi-image keepPictures write fails', async () => {
    persistOnWrite = true
    const done = keepPictures('msg-partial', [
      { mime: 'image/png', data: 'AAAA' },
      { mime: 'image/png', data: 'BBBB' },
      { mime: 'image/png', data: 'CCCC' },
    ])
    pendingWrites[0].resolve()
    pendingWrites[1].reject(new Error('disk full'))
    pendingWrites[2].resolve()
    await done
    expect(usePictures.getState().byMessage['msg-partial']).toBeUndefined()
    expect(storedFiles).toHaveLength(0)
  })

  it('sorts multi-image messages numerically by suffix instead of lexicographically', async () => {
    const dir = picturesDir() as unknown as MockDir
    for (const i of [10, 2, 0, 11, 1, 9]) {
      storedFiles.push(new MockFile(dir, `batch-${i}.png`, 50, 1000 + i))
    }

    await loadPictures()

    expect(usePictures.getState().byMessage['batch']).toEqual([
      'file:///doc/sent-pictures/batch-0.png',
      'file:///doc/sent-pictures/batch-1.png',
      'file:///doc/sent-pictures/batch-2.png',
      'file:///doc/sent-pictures/batch-9.png',
      'file:///doc/sent-pictures/batch-10.png',
      'file:///doc/sent-pictures/batch-11.png',
    ])
  })

  it('evicts whole message groups together so multi-image positional indices never shift', async () => {
    const dir = picturesDir() as unknown as MockDir
    storedFiles.push(new MockFile(dir, 'multi-old-0.jpg', 50, 500))
    storedFiles.push(new MockFile(dir, 'multi-old-1.jpg', 50, 501))
    storedFiles.push(new MockFile(dir, 'multi-old-2.jpg', 50, 502))
    for (let i = 0; i < MAX_SENT_PICTURES - 2; i++) {
      storedFiles.push(new MockFile(dir, `msg-${i}-0.jpg`, 50, 1000 + i))
    }

    await loadPictures()

    expect(usePictures.getState().byMessage['multi-old']).toBeUndefined()
    expect(storedFiles.some((f) => f.name.startsWith('multi-old-'))).toBe(false)
    expect(storedFiles).toHaveLength(MAX_SENT_PICTURES - 2)
  })

  it('skips in-flight writes during concurrent loadPictures and prunePictures scans', async () => {
    persistOnWrite = true
    const dir = picturesDir() as unknown as MockDir
    storedFiles.push(new MockFile(dir, 'existing-0.png', 50, 100))

    const writing = keepPictures('inflight', [
      { mime: 'image/png', data: 'AAA' },
      { mime: 'image/png', data: 'BBB' },
    ])
    pendingWrites[0].resolve()

    await loadPictures()
    expect(usePictures.getState().byMessage['existing']).toEqual(['file:///doc/sent-pictures/existing-0.png'])
    expect(usePictures.getState().byMessage['inflight']).toBeUndefined()

    await prunePictures()
    expect(usePictures.getState().byMessage['inflight']).toBeUndefined()

    pendingWrites[1].resolve()
    await writing
    expect(usePictures.getState().byMessage['inflight']).toEqual([
      'file:///doc/sent-pictures/inflight-0.png',
      'file:///doc/sent-pictures/inflight-1.png',
    ])
  })

  it('loads asynchronously and evicts oldest sent pictures beyond MAX_SENT_PICTURES', async () => {
    const dir = picturesDir() as unknown as MockDir
    for (let i = 0; i < MAX_SENT_PICTURES + 3; i++) {
      storedFiles.push(new MockFile(dir, `msg-${i}-0.jpg`, 50, 1000 + i))
    }

    await loadPictures()

    expect(storedFiles).toHaveLength(MAX_SENT_PICTURES)
    expect(usePictures.getState().byMessage['msg-0']).toBeUndefined()
    expect(usePictures.getState().byMessage['msg-2']).toBeUndefined()
    expect(usePictures.getState().byMessage['msg-3']).toEqual(['file:///doc/sent-pictures/msg-3-0.jpg'])
    expect(usePictures.getState().byMessage[`msg-${MAX_SENT_PICTURES + 2}`]).toEqual([
      `file:///doc/sent-pictures/msg-${MAX_SENT_PICTURES + 2}-0.jpg`,
    ])
  })

  it('evicts oldest sent pictures when total size exceeds MAX_SENT_PICTURE_BYTES', async () => {
    const dir = picturesDir() as unknown as MockDir
    const half = Math.floor(MAX_SENT_PICTURE_BYTES * 0.6)
    storedFiles.push(new MockFile(dir, 'old-0.jpg', half, 100))
    storedFiles.push(new MockFile(dir, 'new-0.jpg', half, 200))

    await loadPictures()

    expect(storedFiles.map((f) => f.name)).toEqual(['new-0.jpg'])
    expect(usePictures.getState().byMessage['old']).toBeUndefined()
    expect(usePictures.getState().byMessage['new']).toEqual(['file:///doc/sent-pictures/new-0.jpg'])
  })
})
