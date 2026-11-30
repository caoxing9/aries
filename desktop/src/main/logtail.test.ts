import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { redact, TAIL_BYTES, TAIL_LINES, tail } from './logtail'

describe('tail', () => {
  it('keeps the last lines of a long log, none of them cut', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sophon-tail-'))
    const path = join(dir, 'service.log')
    const lines = Array.from({ length: 5000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`)
    writeFileSync(path, `${lines.join('\n')}\n`)
    const out = tail(path)!.split('\n')
    expect(out.length).toBe(TAIL_LINES)
    expect(out[out.length - 1]).toBe(lines[lines.length - 1])
    expect(out.every((l) => /^line \d+ x{40}$/.test(l))).toBe(true)
    expect(lines.join('\n').length).toBeGreaterThan(TAIL_BYTES)
  })

  it('reads a short log whole, and nothing when there is none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sophon-tail-'))
    writeFileSync(join(dir, 'a.log'), 'one\ntwo\n')
    expect(tail(join(dir, 'a.log'))).toBe('one\ntwo')
    expect(tail(join(dir, 'missing.log'))).toBeNull()
  })
})

describe('redact', () => {
  it('blanks keys, tokens and the home folder', () => {
    const text = [
      'ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnop',
      'Authorization: Bearer abcdefghijklmnopqrstuv',
      '{"token":"0123456789abcdef"}',
      'credential f00dfeedcafe1234 used',
      'cwd /Users/someone/proj',
      'used sk-ant-api03-qrstuvwxyz0123456',
    ].join('\n')
    const out = redact(text, ['f00dfeedcafe1234'], '/Users/someone')
    expect(out).not.toMatch(/abcdefghijklmnop|0123456789abcdef|f00dfeedcafe1234|someone|qrstuvwxyz/)
    expect(out).toContain('used sk-ant-ap…[redacted]')
    expect(out).toContain('cwd ~/proj')
  })
})
