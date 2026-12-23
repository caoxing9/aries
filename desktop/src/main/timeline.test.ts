import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  ipcMain: { handle: () => {} },
  net: { fetch: () => {} },
  protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
  shell: { openPath: () => {} },
}))

const { addBoundedSet, setBoundedMap, pageType, rootRelative } = await import('./timeline')

describe('main/timeline bounded caches', () => {
  it('evicts oldest entries from bounded Set and refreshes re-added keys', () => {
    const set = new Set<string>()
    for (let i = 0; i < 6; i++) addBoundedSet(set, `k${i}`, 4)
    expect([...set]).toEqual(['k2', 'k3', 'k4', 'k5'])
    addBoundedSet(set, 'k2', 4)
    addBoundedSet(set, 'k6', 4)
    expect([...set]).toEqual(['k4', 'k5', 'k2', 'k6'])
  })

  it('evicts oldest entries from bounded Map and refreshes updated keys', () => {
    const map = new Map<string, number>()
    for (let i = 0; i < 6; i++) setBoundedMap(map, `s${i}`, i, 4)
    expect([...map.keys()]).toEqual(['s2', 's3', 's4', 's5'])
    setBoundedMap(map, 's2', 99, 4)
    setBoundedMap(map, 's6', 6, 4)
    expect([...map.keys()]).toEqual(['s4', 's5', 's2', 's6'])
    expect(map.get('s2')).toBe(99)
  })
})

describe('main/timeline root-relative links of a page', () => {
  const have = (files: string[]) => async (p: string) => files.includes(p)

  it('takes the page folder, then each folder above it, as the site root', async () => {
    const exists = have(['/w/proj/css/app.css'])
    expect(await rootRelative('/css/app.css', ['/w/proj/out/pages'], exists, '/w')).toBe('/w/proj/css/app.css')
  })

  it('prefers the nearest root and the first page folder', async () => {
    const exists = have(['/w/a/x.js', '/w/b/x.js', '/w/a/out/x.js'])
    expect(await rootRelative('/x.js', ['/w/a/out', '/w/b'], exists, '/w')).toBe('/w/a/out/x.js')
  })

  it('stops at the home folder and finds nothing outside the pages', async () => {
    const exists = have(['/secret/x.js'])
    expect(await rootRelative('/x.js', ['/home/me/p'], exists, '/home/me')).toBeNull()
    expect(await rootRelative('/x.js', [], exists, '/home/me')).toBeNull()
  })
})

describe('main/timeline encoding of a page', () => {
  it('says UTF-8 for a page whose bytes are, whether or not it says so itself', () => {
    const bytes = new TextEncoder().encode('<h1>分成与结算 ¥3,600</h1>')
    expect(pageType('text/html', bytes)).toBe('text/html; charset=utf-8')
  })

  it('leaves a page in another encoding, one already told, and other files', () => {
    const gbk = new Uint8Array([0x3c, 0x70, 0x3e, 0xb7, 0xd6, 0xb3, 0xc9])
    expect(pageType('text/html', gbk)).toBe('text/html')
    expect(pageType('text/html; charset=gbk', new Uint8Array())).toBe('text/html; charset=gbk')
    expect(pageType('image/png', new Uint8Array())).toBe('image/png')
  })
})
