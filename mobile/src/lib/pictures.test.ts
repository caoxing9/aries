import { beforeEach, describe, expect, it, vi } from 'vitest'

let pendingWrites: { resolve: () => void; reject: (e: Error) => void; uri: string }[] = []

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
    return []
  }
  delete() {}
}

class MockFile {
  readonly uri: string
  constructor(dir: MockDir, name: string) {
    this.uri = `${dir.uri}/${name}`
  }
  write() {
    return new Promise<void>((resolve, reject) => {
      pendingWrites.push({ resolve, reject, uri: this.uri })
    })
  }
}

vi.mock('expo-file-system', () => ({
  Directory: MockDir,
  File: MockFile,
  Paths: { document: new MockDir('file:///doc') },
}))

const { clearPictures, keepPictures, usePictures } = await import('./pictures')

beforeEach(() => {
  pendingWrites = []
  clearPictures()
})

describe('keepPictures write ordering and error safety', () => {
  it('publishes file URIs into usePictures only after file.write resolves', async () => {
    const done = keepPictures('msg-1', [{ mime: 'image/png', data: 'AAAA' }])
    expect(pendingWrites).toHaveLength(1)
    // Must NOT publish before the async disk write finishes.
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

  it('does not resurrect cleared pictures if clearPictures runs mid-write', async () => {
    const done = keepPictures('msg-race', [{ mime: 'image/png', data: 'AAAA' }])
    clearPictures()
    pendingWrites[0].resolve()
    await done
    expect(usePictures.getState().byMessage['msg-race']).toBeUndefined()
  })
})
