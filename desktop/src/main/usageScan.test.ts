import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readLines } from './usageScan'

function file(text: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'usage-scan-')), 'log.jsonl')
  writeFileSync(path, text)
  return path
}

async function lines(path: string, from: number, to: number, chunk: number, longest = 1 << 20) {
  const seen: string[] = []
  const consumed = await readLines(path, from, to, (l) => seen.push(l), chunk, longest)
  return { seen, consumed }
}

describe('readLines', () => {
  it('reads a log a chunk at a time, lines split across chunks whole', async () => {
    const text = 'alpha\nbeta-beta\n\ngamma\n'
    const path = file(text)
    for (const chunk of [1, 2, 3, 5, 64]) {
      expect(await lines(path, 0, text.length, chunk)).toEqual({
        seen: ['alpha', 'beta-beta', 'gamma'],
        consumed: text.length,
      })
    }
  })

  it('stops after the last whole line, to go on from there', async () => {
    const text = 'one\ntwo\nthr'
    const path = file(text)
    const first = await lines(path, 0, text.length, 3)
    expect(first).toEqual({ seen: ['one', 'two'], consumed: 8 })
    writeFileSync(path, text + 'ee\n')
    expect(await lines(path, first.consumed, text.length + 3, 3)).toEqual({ seen: ['three'], consumed: 14 })
  })

  it('skips a line too long to keep and reads on after it', async () => {
    const long = 'x'.repeat(100)
    const text = `a\n${long}\nb\n`
    const path = file(text)
    for (const chunk of [4, 7, 200]) {
      expect(await lines(path, 0, text.length, chunk, 10)).toEqual({ seen: ['a', 'b'], consumed: text.length })
    }
  })

  it('keeps multibyte characters split across chunks', async () => {
    const text = '用量\n本机会话\n'
    const path = file(text)
    const size = Buffer.byteLength(text)
    expect(await lines(path, 0, size, 2)).toEqual({ seen: ['用量', '本机会话'], consumed: size })
  })
})
