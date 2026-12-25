import { beforeEach, describe, expect, it } from 'vitest'
import {
  cachedHighlightHtml,
  clearHighlightCache,
  highlightCacheStats,
  highlightCodeHtml,
  highlightCodeHtmlSync,
  loadHighlighterForLanguage,
  resolveLanguage,
  storeHighlightHtml,
} from './shiki'

describe('shiki core highlighter and byte-budgeted LRU cache', () => {
  beforeEach(() => {
    clearHighlightCache()
  })

  it('resolves curated languages and aliases while returning null for unsupported exotic languages', () => {
    expect(resolveLanguage('ts')).toBe('typescript')
    expect(resolveLanguage('TSX')).toBe('tsx')
    expect(resolveLanguage('py')).toBe('python')
    expect(resolveLanguage('rs')).toBe('rust')
    expect(resolveLanguage('bash')).toBe('shellscript')
    expect(resolveLanguage('yml')).toBe('yaml')
    expect(resolveLanguage('dockerfile')).toBe('docker')
    expect(resolveLanguage('makefile')).toBe('make')
    expect(resolveLanguage('protobuf')).toBe('proto')
    expect(resolveLanguage('c++')).toBe('cpp')
    expect(resolveLanguage('wolfram')).toBeNull()
    expect(resolveLanguage('emacs-lisp')).toBeNull()
    expect(resolveLanguage('')).toBeNull()
  })

  it('highlights common languages with the JS regex engine across themes and falls back for unknown langs', async () => {
    const tsHtml = await highlightCodeHtml('const x: number = 42', 'ts', 'github')
    expect(tsHtml).toContain('<pre')
    expect(tsHtml).toContain('42')
    expect(cachedHighlightHtml('const x: number = 42', 'typescript', 'github')).toBe(tsHtml)

    const draculaHtml = await highlightCodeHtml('fn main() {}', 'rust', 'dracula')
    expect(draculaHtml).toContain('<pre')

    const protoLoaded = await loadHighlighterForLanguage('protobuf', 'nord')
    expect(protoLoaded?.langId).toBe('proto')
    expect(protoLoaded?.pair.dark).toBe('nord')

    const unknown = await highlightCodeHtml('Plot[Sin[x], {x, 0, 6}]', 'wolfram', 'github')
    expect(unknown).toBeNull()

    clearHighlightCache()
    const syncHtml = highlightCodeHtmlSync('const y = 99', 'ts', 'github')
    expect(syncHtml).toContain('<pre')
    expect(syncHtml).toContain('99')
    expect(cachedHighlightHtml('const y = 99', 'typescript', 'github')).toBe(syncHtml)
    expect(highlightCodeHtmlSync('select 1', 'wolfram', 'github')).toBeNull()
  })

  it('enforces byte-budgeted LRU eviction and promotes hits to MRU', () => {
    const chunk = 'x'.repeat(200)
    const budget = 1100

    storeHighlightHtml('code-a', 'ts', 'github', chunk, budget)
    storeHighlightHtml('code-b', 'ts', 'github', chunk, budget)
    expect(cachedHighlightHtml('code-a', 'ts', 'github')).toBe(chunk)

    storeHighlightHtml('code-c', 'ts', 'github', chunk, budget)

    expect(cachedHighlightHtml('code-a', 'ts', 'github')).toBe(chunk)
    expect(cachedHighlightHtml('code-b', 'ts', 'github')).toBeNull()
    expect(cachedHighlightHtml('code-c', 'ts', 'github')).toBe(chunk)
    expect(highlightCacheStats().bytes).toBeLessThanOrEqual(budget)

    storeHighlightHtml('huge', 'ts', 'github', 'y'.repeat(1000), budget)
    expect(cachedHighlightHtml('huge', 'ts', 'github')).toBeNull()
    expect(cachedHighlightHtml('code-c', 'ts', 'github')).toBe(chunk)
  })
})
