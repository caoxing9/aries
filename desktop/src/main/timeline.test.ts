import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  ipcMain: { handle: () => {} },
  net: { fetch: () => {} },
  protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
  shell: { openPath: () => {} },
}))

const { addBoundedSet, setBoundedMap, rootRelative, textType } = await import('./timeline')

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
  const utf8 = (text: string) => new TextEncoder().encode(text)
  const gbk = [0xb7, 0xd6, 0xb3, 0xc9, 0xd3, 0xeb, 0xbd, 0xe1, 0xcb, 0xe3]

  it('says UTF-8 for a page or a text that names no encoding and reads as UTF-8', () => {
    expect(textType('text/html', utf8('<h1>分成与结算 ¥3,600</h1>'))).toBe('text/html; charset=utf-8')
    expect(textType('text/plain', utf8('分成与结算'))).toBe('text/plain; charset=utf-8')
  })

  it('a broken byte does not make it another encoding', () => {
    expect(textType('text/html', new Uint8Array([...utf8('<h1>分成与结算</h1>'), 0xff]))).toBe(
      'text/html; charset=utf-8',
    )
  })

  it('leaves the rest to Chromium: other encodings, a byte order mark, what the page or the type says', () => {
    expect(textType('text/html', new Uint8Array(gbk))).toBe('text/html')
    expect(textType('text/html', new Uint8Array([0xff, 0xfe, 0x3c, 0x00]))).toBe('text/html')
    expect(textType('text/html', utf8('<meta charset=gbk><p>分成</p>'))).toBe('text/html')
    expect(textType('text/html; charset=gbk', utf8('分成'))).toBe('text/html; charset=gbk')
    expect(textType('image/png', utf8(''))).toBe('image/png')
  })
})
