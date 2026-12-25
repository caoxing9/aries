import { describe, expect, it } from 'vitest'
import { MARKDOWN_CHUNK_CHARS, markdownChunks } from './markdownChunks'

describe('markdownChunks', () => {
  it('keeps normal documents up to MARKDOWN_CHUNK_CHARS as a single chunk', () => {
    expect(MARKDOWN_CHUNK_CHARS).toBeGreaterThanOrEqual(36_000)
    expect(MARKDOWN_CHUNK_CHARS).toBeLessThanOrEqual(48_000)
    const doc = `${'# Heading\n\nparagraph text '.repeat(1000)}`.slice(0, MARKDOWN_CHUNK_CHARS)
    expect(markdownChunks(doc)).toEqual([doc])
  })

  it('keeps indented fenced code blocks inside list items intact across blank lines', () => {
    const indentedBackticks = [
      '- Step one:',
      '    ```ts',
      '    const first = 1',
      '',
      '    const second = 2',
      '    ```',
    ].join('\n')
    const indentedTildes = ['1. Step two:', '  ~~~sh', '  echo one', '', '  echo two', '  ~~~'].join('\n')
    const doc = [
      '# Intro',
      'alpha '.repeat(35),
      '',
      indentedBackticks,
      '',
      indentedTildes,
      '',
      '# Outro',
      'omega '.repeat(35),
    ].join('\n')
    const chunks = markdownChunks(doc, 180)
    expect(chunks.length).toBeGreaterThan(2)
    expect(chunks.some((c) => c.includes(indentedBackticks))).toBe(true)
    expect(chunks.some((c) => c.includes(indentedTildes))).toBe(true)
  })

  it('does not treat inline triple-backtick code spans as unclosed fences', () => {
    const doc = ['  ```inline```', '', 'para one '.repeat(30), '', '# Second', 'para two '.repeat(30)].join('\n')
    const chunks = markdownChunks(doc, 220)
    expect(chunks.length).toBeGreaterThan(1)
  })

  it('appends referenced link definitions only to chunks that reference them without duplicating', () => {
    const doc = [
      'See [Guide][docs] and [API][] and ![Logo][Brand Logo].',
      'filler '.repeat(40),
      '',
      'Middle chunk has no reference links at all.',
      'middle '.repeat(40),
      '',
      'Tail chunk mentions [Shortcut] and defines everything.',
      '',
      '[docs]: https://example.com/docs "Docs"',
      '[api]: https://example.com/api',
      '[brand logo]:',
      '  https://example.com/logo.png',
      '  "Brand"',
      '[shortcut]: https://example.com/short',
    ].join('\n')
    const chunks = markdownChunks(doc, 260)
    expect(chunks.length).toBeGreaterThanOrEqual(3)

    const first = chunks[0]
    expect(first).toContain('[docs]: https://example.com/docs "Docs"')
    expect(first).toContain('[api]: https://example.com/api')
    expect(first).toContain('[brand logo]:\n  https://example.com/logo.png\n  "Brand"')
    expect(first).not.toContain('[shortcut]:')

    const middle = chunks.find((c) => c.includes('Middle chunk has no reference links'))
    expect(middle).toBeDefined()
    expect(middle).not.toContain('[docs]:')
    expect(middle).not.toContain('[api]:')

    const tail = chunks[chunks.length - 1]
    expect(tail.match(/\[shortcut\]:/g)).toHaveLength(1)
  })

  it('appends referenced footnote definitions and transitive link definitions to chunks using them', () => {
    const footnoteDef = [
      '[^detail]: Multi-line explanation referencing [Spec][spec-url].',
      '',
      '    Second paragraph of the footnote.',
    ].join('\n')
    const doc = [
      'Claim backed by evidence[^detail].',
      'body '.repeat(45),
      '',
      'Unrelated section with no citations.',
      'plain '.repeat(45),
      '',
      footnoteDef,
      '',
      '[spec-url]: https://example.com/spec',
    ].join('\n')

    const chunks = markdownChunks(doc, 240)
    expect(chunks.length).toBeGreaterThanOrEqual(3)

    expect(chunks[0]).toContain(footnoteDef)
    expect(chunks[0]).toContain('[spec-url]: https://example.com/spec')

    const middle = chunks.find((c) => c.includes('Unrelated section with no citations'))
    expect(middle).toBeDefined()
    expect(middle).not.toContain('[^detail]:')
    expect(middle).not.toContain('[spec-url]:')

    const defChunk = chunks.find((c) => c.startsWith('[^detail]:') || c.includes(`\n${footnoteDef}`))
    expect(defChunk).toBeDefined()
    expect(defChunk!.match(/\[\^detail\]:/g)).toHaveLength(1)
  })

  it('ignores reference-like syntax inside fenced code blocks', () => {
    const doc = [
      'Uses [fake] in prose.',
      'pad '.repeat(45),
      '',
      '```md',
      '[fake]: https://not-a-real-def.example',
      '[^faked]: also inside code',
      '```',
      '',
      'Closing prose.',
    ].join('\n')
    const chunks = markdownChunks(doc, 160)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks[0]).not.toContain('https://not-a-real-def.example')
    expect(chunks[0]).not.toContain('[^faked]:')
  })
})
