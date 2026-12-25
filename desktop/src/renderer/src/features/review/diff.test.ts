import { describe, expect, it } from 'vitest'
import {
  diffFileOf,
  diffSetOf,
  errorOf,
  type LineComment,
  oneSided,
  reviewMessage,
  wordSpans,
  sideText,
  splitRows,
  unifiedRows,
} from './diff'
import { indexCommentsByAnchor, splitMarkedTokens } from './DiffView'
import { TokenLruCache } from './highlight'
import { type Changes, pruneReviewChanges } from './store'

const wire = {
  path: 'src/app.ts',
  isNew: false,
  isDeleted: false,
  additions: 3,
  deletions: 2,
  hunks: [
    {
      oldStart: 10,
      oldCount: 5,
      newStart: 10,
      newCount: 6,
      lines: [
        { type: 'context', content: 'a' },
        { type: 'remove', content: 'b' },
        { type: 'remove', content: 'c' },
        { type: 'add', content: 'B' },
        { type: 'add', content: 'C' },
        { type: 'add', content: 'D' },
        { type: 'context', content: 'e' },
        { type: 'weird', content: 'ignored' },
      ],
    },
  ],
}

describe('diffFileOf', () => {
  it('reads a file and drops unknown line kinds', () => {
    const f = diffFileOf(wire)!
    expect(f.path).toBe('src/app.ts')
    expect(f.status).toBe('ok')
    expect(f.hunks[0].lines).toHaveLength(7)
  })
  it('refuses what has no path', () => {
    expect(diffFileOf({ hunks: [] })).toBeNull()
    expect(diffFileOf(null)).toBeNull()
  })
  it('keeps why a file has no lines', () => {
    expect(diffFileOf({ path: 'x.png', hunks: [], status: 'binary' })!.status).toBe('binary')
  })
})

describe('diffSetOf and errorOf', () => {
  it('reads the files, too large, and an error as an object', () => {
    const d = diffSetOf({ files: [wire, { nope: 1 }], diffTooLarge: true, error: { message: 'boom' } })
    expect(d.files).toHaveLength(1)
    expect(d.tooLarge).toBe(true)
    expect(d.error).toBe('boom')
  })
  it('reads an error as a string', () => {
    expect(errorOf({ error: 'nope' })).toBe('nope')
    expect(errorOf({})).toBeUndefined()
  })
})

describe('rows', () => {
  const f = diffFileOf(wire)!
  it('numbers unified rows on both sides', () => {
    const rows = unifiedRows(f)
    expect(rows[0]).toMatchObject({ type: 'hunk', label: '@@ -10,5 +10,6 @@', hidden: 9 })
    const lines = rows.filter((r) => r.type === 'line')
    expect(lines.map((r) => [r.kind, r.oldLine, r.newLine])).toEqual([
      ['context', 10, 10],
      ['remove', 11, undefined],
      ['remove', 12, undefined],
      ['add', undefined, 11],
      ['add', undefined, 12],
      ['add', undefined, 13],
      ['context', 13, 14],
    ])
  })
  it('pairs removed with added lines in split rows', () => {
    const rows = splitRows(f).filter((r) => r.type === 'pair')
    expect(rows.map((r) => [r.old?.content ?? null, r.new?.content ?? null])).toEqual([
      ['a', 'a'],
      ['b', 'B'],
      ['c', 'C'],
      [null, 'D'],
      ['e', 'e'],
    ])
    expect(rows[3].new?.line).toBe(13)
  })
  it('starts a new change when a removal follows additions', () => {
    const g = diffFileOf({
      path: 'x',
      hunks: [
        {
          oldStart: 1,
          oldCount: 2,
          newStart: 1,
          newCount: 1,
          lines: [
            { type: 'add', content: 'n' },
            { type: 'remove', content: 'o' },
            { type: 'remove', content: 'p' },
          ],
        },
      ],
    })!
    const rows = splitRows(g).filter((r) => r.type === 'pair')
    expect(rows.map((r) => [r.old?.content ?? null, r.new?.content ?? null])).toEqual([
      [null, 'n'],
      ['o', null],
      ['p', null],
    ])
  })
  it('gives each side its text and where its lines came from', () => {
    expect(sideText(f.hunks[0], 'new')).toEqual({ code: 'a\nB\nC\nD\ne', map: [0, 3, 4, 5, 6] })
    expect(sideText(f.hunks[0], 'old')).toEqual({ code: 'a\nb\nc\ne', map: [0, 1, 2, 6] })
  })
  it('knows a one-sided file', () => {
    expect(oneSided(f)).toBe(false)
    expect(oneSided({ ...f, isNew: true })).toBe(true)
  })
})

describe('reviewMessage', () => {
  const c = (over: Partial<LineComment>): LineComment => ({
    id: 'x',
    path: 'a.ts',
    side: 'new',
    start: 3,
    end: 3,
    text: 'hm',
    ...over,
  })
  it('words one file', () => {
    expect(
      reviewMessage(
        [c({ start: 12, end: 12, text: ' rename this ' }), c({ start: 3, end: 5, side: 'old', text: 'why?' })],
        'Looks good otherwise',
      ),
    ).toBe('Review of `a.ts`:\n\n- lines 3–5 (old): why?\n- line 12: rename this\n\nLooks good otherwise')
  })
  it('groups comments by file across files', () => {
    expect(reviewMessage([c({}), c({ path: 'b.ts', start: 1, end: 1, text: 'x' })], '')).toBe(
      'Review of the uncommitted changes:\n\n`a.ts`\n- line 3: hm\n\n`b.ts`\n- line 1: x',
    )
  })
  it('sends a note alone', () => {
    expect(reviewMessage([], '  tidy up  ')).toBe('Review of the uncommitted changes:\n\ntidy up')
  })
})

describe('wordSpans', () => {
  it('marks the words that changed', () => {
    const [a, b] = wordSpans("const host = 'localhost'", "const host = '127.0.0.1'")
    expect(a.map(([f, e]) => "const host = 'localhost'".slice(f, e))).toEqual(['localhost'])
    expect(b.map(([f, e]) => "const host = '127.0.0.1'".slice(f, e))).toEqual(['127.0.0.1'])
  })
  it('marks only what was added', () => {
    const [a, b] = wordSpans('const port = 3000', 'const port = Number(process.env.PORT ?? 3000)')
    expect(a).toEqual([])
    expect(b.map(([f, e]) => 'const port = Number(process.env.PORT ?? 3000)'.slice(f, e))).toEqual([
      'Number(process.env.PORT ??',
      ')',
    ])
  })
  it('marks nothing when the whole line changed', () => {
    expect(wordSpans('alpha beta', 'gamma delta')).toEqual([[], []])
  })
})

describe('diff view indexing and cache eviction', () => {
  it('splits syntax tokens across sorted word-diff marks with a single pointer pass', () => {
    const pieces = [
      { content: 'const ', style: { color: 'purple' } },
      { content: 'host = ', style: { color: 'black' } },
      { content: "'127.0.0.1'", style: { color: 'green' } },
    ]
    const segs = splitMarkedTokens(pieces, [[14, 23]])
    expect(segs.map((s) => [s.text, s.marked])).toEqual([
      ['const ', false],
      ['host = ', false],
      ["'", false],
      ['127.0.0.1', true],
      ["'", false],
    ])
  })

  it('indexes comments by side:end for O(1) row lookups', () => {
    const comments: LineComment[] = [
      { id: 'c1', path: 'a.ts', side: 'new', start: 10, end: 12, text: 'first' },
      { id: 'c2', path: 'a.ts', side: 'new', start: 12, end: 12, text: 'second' },
      { id: 'c3', path: 'a.ts', side: 'old', start: 5, end: 5, text: 'old' },
    ]
    const map = indexCommentsByAnchor(comments)
    expect(map.get('new:12')?.map((c) => c.id)).toEqual(['c1', 'c2'])
    expect(map.get('old:5')?.map((c) => c.id)).toEqual(['c3'])
    expect(map.get('new:1')).toBeUndefined()
  })

  it('evicts least-recently-used diff token entries when line budget is exceeded', () => {
    const lru = new TokenLruCache(100, 10)
    const p1 = Promise.resolve(new Map())
    const p2 = Promise.resolve(new Map())
    const p3 = Promise.resolve(new Map())
    lru.set('f1', p1, 45)
    lru.set('f2', p2, 45)
    expect(lru.get('f1')).toBe(p1)
    lru.set('f3', p3, 45)
    expect(lru.size).toBe(2)
    expect(lru.lines).toBe(90)
    expect(lru.get('f2')).toBeUndefined()
    expect(lru.get('f1')).toBe(p1)
    expect(lru.get('f3')).toBe(p3)
  })

  it('prunes review changes to cap while preserving active watched cwd', () => {
    const mk = (): Changes => ({ loaded: true, files: [], tooLarge: false })
    const all: Record<string, Changes> = {
      '/w0': mk(),
      '/w1': mk(),
      '/w2': mk(),
      '/w3': mk(),
    }
    const pruned = pruneReviewChanges(all, '/w0', 2)
    expect(Object.keys(pruned)).toEqual(['/w0', '/w3'])
  })
})
