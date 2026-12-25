import { afterEach, describe, expect, it } from 'vitest'
import { setZh, tn, zhTable } from './i18n'

function referenceTn(en: string): string {
  const table = zhTable()
  if (en in table) return table[en]
  let best: { literal: number; out: string } | null = null
  for (const [template, cn] of Object.entries(table)) {
    if (!template.includes('{}')) continue
    const parts = template.split('{}')
    const pattern = new RegExp(`^${parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('([\\s\\S]*?)')}$`)
    const m = pattern.exec(en)
    if (!m) continue
    const literal = template.length - 2 * (parts.length - 1)
    if (best && best.literal >= literal) continue
    const args = m.slice(1)
    let i = 0
    best = {
      literal,
      out: cn.replace(/\{\}/g, () => {
        const arg = args[i++] ?? ''
        return table[arg] ?? arg
      }),
    }
  }
  return best?.out ?? en
}

afterEach(() => {
  setZh(false)
})

describe('i18n tn optimization parity', () => {
  it('matches reference regex translation for every template in zhTable and repeated memoized calls', () => {
    setZh(true)
    const table = zhTable()
    let tested = 0
    for (const template of Object.keys(table)) {
      if (!template.includes('{}')) continue
      const parts = template.split('{}')
      const sample = parts.map((p, idx) => (idx < parts.length - 1 ? `${p}val_${idx}` : p)).join('')
      if (sample.length > 512) continue
      const expected = referenceTn(sample)
      expect(tn(sample)).toBe(expected)
      expect(tn(sample)).toBe(expected)
      tested++
    }
    expect(tested).toBeGreaterThan(200)
  })

  it('preserves nested translation of arguments, passes through long strings, and avoids backtracking', () => {
    setZh(true)
    expect(tn('Could not load: File')).toBe(referenceTn('Could not load: File'))
    expect(tn('Unmatched error string 12345')).toBe('Unmatched error string 12345')

    const longTrace = `Error: ${'x'.repeat(600)}`
    expect(tn(longTrace)).toBe(longTrace)

    const adversarial = `${'a / b in '.repeat(45)}end`
    expect(adversarial.length).toBeLessThanOrEqual(512)
    const t0 = Date.now()
    const got = tn(adversarial)
    const dt = Date.now() - t0
    expect(got).toBe(referenceTn(adversarial))
    expect(dt).toBeLessThan(20)

    setZh(false)
    expect(tn('Could not load: File')).toBe('Could not load: File')
  })
})
