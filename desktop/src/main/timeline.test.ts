import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  ipcMain: { handle: () => {} },
  protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
  shell: { openPath: () => {} },
}))

const { rootRelative, serveFile, textType, urlFilePath } = await import('./timeline')

const tempDirs: string[] = []
const makeTemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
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
})
