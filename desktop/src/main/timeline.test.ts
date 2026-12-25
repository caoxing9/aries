import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  ipcMain: { handle: () => {} },
  protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
  shell: { openPath: () => {} },
}))

const { addBoundedSet, recordOf, resetTimelineCaches, rootRelative, serveFile, setBoundedMap, textType, urlFilePath } =
  await import('./timeline')
const pictures = await import('./bridge/pictures')

const tempDirs: string[] = []
const makeTemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.useRealTimers()
  resetTimelineCaches()
  pictures.resetPictureCaches()
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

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

describe('main/timeline serveFile direct streaming & ranges', () => {
  it('streams text files larger than 32 KB with exact content and UTF-8 charset even when a multibyte char crosses the peek boundary', async () => {
    const dir = makeTemp('aries-serve-')
    const file = join(dir, 'big.txt')
    const content = `${'a'.repeat(32 * 1024 - 1)}中文内容${'z'.repeat(40 * 1024)}`
    writeFileSync(file, content)
    const res = await serveFile(new Request(`aries-file://${encodeURI(file)}`))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res.headers.get('content-length')).toBe(String(Buffer.byteLength(content)))
    expect(await res.text()).toBe(content)
  })

  it('serves Range requests directly with 206 and rejects out-of-bounds with 416', async () => {
    const dir = makeTemp('aries-range-')
    const file = join(dir, 'data.bin')
    writeFileSync(file, '0123456789abcdef')
    const ok = await serveFile(new Request(`aries-file://${encodeURI(file)}`, { headers: { Range: 'bytes=4-9' } }))
    expect(ok.status).toBe(206)
    expect(ok.headers.get('content-range')).toBe('bytes 4-9/16')
    expect(await ok.text()).toBe('456789')

    const suffix = await serveFile(new Request(`aries-file://${encodeURI(file)}`, { headers: { Range: 'bytes=-4' } }))
    expect(suffix.status).toBe(206)
    expect(await suffix.text()).toBe('cdef')

    const bad = await serveFile(new Request(`aries-file://${encodeURI(file)}`, { headers: { Range: 'bytes=20-30' } }))
    expect(bad.status).toBe(416)
    expect(bad.headers.get('content-range')).toBe('bytes */16')
  })

  it('returns 404 for missing files', async () => {
    const res = await serveFile(new Request('aries-file:///nonexistent/aries-missing-file.txt'))
    expect(res.status).toBe(404)
  })

  it('strips leading slash before drive letters on win32 and serves vtt, xhtml, apng, and jfif MIME types', async () => {
    expect(urlFilePath('/C:/Users/me/index.html', 'win32')).toBe('C:/Users/me/index.html')
    expect(urlFilePath('/d:/work/a%20b.txt', 'win32')).toBe('d:/work/a b.txt')
    expect(urlFilePath('/C:/Users/me/index.html', 'darwin')).toBe('/C:/Users/me/index.html')

    const dir = makeTemp('aries-mime-')
    const cases: [string, string][] = [
      ['captions.vtt', 'text/vtt'],
      ['doc.xhtml', 'application/xhtml+xml'],
      ['anim.apng', 'image/apng'],
      ['photo.jfif', 'image/jpeg'],
    ]
    for (const [name, expected] of cases) {
      const p = join(dir, name)
      writeFileSync(p, 'content')
      const res = await serveFile(new Request(`aries-file://${encodeURI(p)}`, { method: 'HEAD' }))
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe(expected)
    }
  })

  it('scans past 32 KB pure-ASCII prefixes before forcing charset=utf-8', async () => {
    const dir = makeTemp('aries-sniff-')
    const asciiPrefix = Buffer.alloc(40 * 1024, 0x20)
    const gbkBytes = Buffer.from([0xb7, 0xd6, 0xb3, 0xc9, 0xd3, 0xeb, 0xbd, 0xe1, 0xcb, 0xe3])

    const gbkTxt = join(dir, 'late-gbk.txt')
    writeFileSync(gbkTxt, Buffer.concat([asciiPrefix, gbkBytes]))
    const gbkRes = await serveFile(new Request(`aries-file://${encodeURI(gbkTxt)}`))
    expect(gbkRes.headers.get('content-type')).toBe('text/plain')

    const metaHtml = join(dir, 'late-meta.html')
    writeFileSync(metaHtml, Buffer.concat([asciiPrefix, Buffer.from('<meta charset="gbk"><p>hi</p>')]))
    const metaRes = await serveFile(new Request(`aries-file://${encodeURI(metaHtml)}`))
    expect(metaRes.headers.get('content-type')).toBe('text/html')

    const utf8Txt = join(dir, 'late-utf8.txt')
    writeFileSync(utf8Txt, Buffer.concat([asciiPrefix, Buffer.from('中文内容', 'utf8')]))
    const utf8Res = await serveFile(new Request(`aries-file://${encodeURI(utf8Txt)}`))
    expect(utf8Res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
  })

  it('force-refreshes Codex sessions in recordOf and expires negative lookups after 5s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-02T00:00:00Z'))
    const codexHome = makeTemp('aries-recordof-')
    const sessions = join(codexHome, 'sessions', '2026', '01', '02')
    mkdirSync(sessions, { recursive: true })
    const prevCodex = process.env.CODEX_HOME
    process.env.CODEX_HOME = codexHome
    try {
      const existingId = 'aaaaaaaa-1111-4111-8111-000000000001'
      const existingPath = join(sessions, `rollout-${existingId}.jsonl`)
      writeFileSync(existingPath, '{}\n')
      expect(await recordOf('codex', '/tmp/p', existingId)).toBe(existingPath)

      const newId = 'aaaaaaaa-1111-4111-8111-000000000002'
      expect(await recordOf('codex', '/tmp/p', newId)).toBeNull()

      const newPath = join(sessions, `rollout-${newId}.jsonl`)
      writeFileSync(newPath, '{}\n')
      expect(await recordOf('codex', '/tmp/p', newId)).toBeNull()

      vi.advanceTimersByTime(5100)
      expect(await recordOf('codex', '/tmp/p', newId)).toBe(newPath)
    } finally {
      if (prevCodex === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = prevCodex
    }
  })
})

describe('main/bridge/pictures async store, pruning, header index, and streaming search', () => {
  it('stores, reads, and LRU-prunes sent-pictures asynchronously', async () => {
    const dataDir = makeTemp('aries-pics-data-')
    const prev = process.env.ARIES_DATA_DIR
    process.env.ARIES_DATA_DIR = dataDir
    try {
      await pictures.keep('msg-1', 'first prompt', ['data:image/png;base64,AAAA'])
      expect(await pictures.of('msg-1', '')).toEqual(['data:image/png;base64,AAAA'])
      expect(await pictures.of('unknown-id', 'first prompt')).toEqual(['data:image/png;base64,AAAA'])

      const sent = join(dataDir, 'sent-pictures')
      const now = Date.now() / 1000
      for (let i = 0; i < 4; i++) {
        const p = join(sent, `old-${i}.json`)
        writeFileSync(p, JSON.stringify([`data:image/png;base64,${'x'.repeat(200)}`]))
        utimesSync(p, now - 100 + i, now - 100 + i)
      }
      const removed = await pictures.pruneSent(10_000, 3)
      expect(removed).toBeGreaterThanOrEqual(3)
    } finally {
      if (prev === undefined) delete process.env.ARIES_DATA_DIR
      else process.env.ARIES_DATA_DIR = prev
    }
  })

  it('streams Codex sessions using 4 KB cwd header index and finds sessions via shared index', async () => {
    const codexHome = makeTemp('aries-codex-')
    const sessions = join(codexHome, 'sessions', '2026', '12', '25')
    mkdirSync(sessions, { recursive: true })
    const sessionUuid = '11111111-2222-3333-4444-555555555555'
    const otherFile = join(sessions, 'rollout-other.jsonl')
    const matchFile = join(sessions, `rollout-${sessionUuid}.jsonl`)
    writeFileSync(
      otherFile,
      `${JSON.stringify({ payload: { cwd: '/wrong/project' } })}\n${JSON.stringify({
        payload: {
          role: 'user',
          id: 'm1',
          content: [
            { type: 'input_text', text: 'check screenshot' },
            { type: 'input_image', image_url: 'data:image/png;base64,WRONG' },
          ],
        },
      })}\n`,
    )
    writeFileSync(
      matchFile,
      `${JSON.stringify({ payload: { cwd: '/right/project' } })}\n${'{"noise":"'}${'a'.repeat(70_000)}"}\n${JSON.stringify(
        {
          payload: {
            role: 'user',
            id: 'm1',
            content: [
              { type: 'input_text', text: 'check screenshot' },
              { type: 'input_image', image_url: 'data:image/png;base64,RIGHT' },
            ],
          },
        },
      )}\n`,
    )
    const prevCodex = process.env.CODEX_HOME
    const prevClaude = process.env.CLAUDE_CONFIG_DIR
    process.env.CODEX_HOME = codexHome
    process.env.CLAUDE_CONFIG_DIR = join(codexHome, 'no-claude')
    try {
      expect(await pictures.findCodexSession(sessionUuid)).toBe(matchFile)
      const [a, b] = await Promise.all([
        pictures.findInRecords('/right/project', 'm1', 'check screenshot'),
        pictures.findInRecords('/right/project', 'm1', 'check screenshot'),
      ])
      expect(a).toEqual(['data:image/png;base64,RIGHT'])
      expect(b).toEqual(['data:image/png;base64,RIGHT'])
    } finally {
      if (prevCodex === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = prevCodex
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevClaude
    }
  })
})
