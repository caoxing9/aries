import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/i18n', () => ({ t: (s: string) => s, tf: (s: string) => s }))
vi.mock('@/lib/notice', () => ({ notify: () => {} }))
vi.mock('@/lib/pictures', () => ({
  keepPictures: () => {},
  usePictures: (sel: (s: { byMessage: Record<string, string[]> }) => unknown) => sel({ byMessage: {} }),
}))
vi.mock('@/lib/app', () => ({ session: () => null }))

const { bindSession } = await import('./store')
const { MAX_FETCHED_PICTURES, clearFetchedPictures, getFetchedPictures, recordFetchedPictures } =
  await import('./pictures')

beforeEach(() => {
  clearFetchedPictures()
})

describe('fetched remote picture LRU cache', () => {
  it('caps cached entries at MAX_FETCHED_PICTURES and evicts least-recently-used messages', () => {
    for (let i = 0; i < MAX_FETCHED_PICTURES; i++) {
      recordFetchedPictures(`m-${i}`, [`data:image/png;base64,${i}`])
    }
    // Touch m-0 so it becomes most recently used; m-1 should be evicted next.
    expect(getFetchedPictures('m-0')).toEqual(['data:image/png;base64,0'])

    recordFetchedPictures('m-new', ['data:image/png;base64,new'])
    expect(getFetchedPictures('m-0')).toEqual(['data:image/png;base64,0'])
    expect(getFetchedPictures('m-1')).toBeUndefined()
    expect(getFetchedPictures('m-new')).toEqual(['data:image/png;base64,new'])
  })

  it('clears cached remote pictures when switching hosts via bindSession', () => {
    recordFetchedPictures('m-host-a', ['data:image/png;base64,AAA'])
    expect(getFetchedPictures('m-host-a')).toEqual(['data:image/png;base64,AAA'])

    bindSession(null)
    expect(getFetchedPictures('m-host-a')).toBeUndefined()
  })
})
