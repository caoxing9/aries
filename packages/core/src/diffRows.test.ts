import { describe, expect, it } from 'vitest'
import {
  badgeOf,
  clampDiffLine,
  clampDiffWidth,
  type DiffFile,
  diffFileOf,
  diffSetOf,
  errorOf,
  expandTabs,
  type LineComment,
  MAX_DIFF_LINE_CHARS,
  MAX_DIFF_WIDTH,
  oneSided,
  reviewMessage,
  sideText,
  splitFileRows,
  splitPath,
  splitRows,
  totals,
  unifiedFileRows,
  unifiedFilesRows,
  unifiedRows,
  wordMarks,
  wordSpans,
} from './diffRows'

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

describe('re-exported diffView parsers and helpers', () => {
  it('reads a file and drops unknown line kinds', () => {
    const f = diffFileOf(wire)!
    expect(f.path).toBe('src/app.ts')
    expect(f.status).toBe('ok')
    expect(f.hunks[0].lines).toHaveLength(7)
    expect(badgeOf(f)).toBe('M')
    expect(splitPath(f.path)).toEqual({ name: 'app.ts', dir: 'src' })
    expect(totals([f])).toEqual({ additions: 3, deletions: 2 })
  })

  it('refuses payloads without a path and keeps non-ok status', () => {
    expect(diffFileOf({ hunks: [] })).toBeNull()
    expect(diffFileOf(null)).toBeNull()
    expect(diffFileOf({ path: 'x.png', hunks: [], status: 'binary' })!.status).toBe('binary')
  })

  it('reads diff sets and string or object errors', () => {
    const d = diffSetOf({ files: [wire, { nope: 1 }], diffTooLarge: true, error: { message: 'boom' } })
    expect(d.files).toHaveLength(1)
    expect(d.tooLarge).toBe(true)
    expect(d.error).toBe('boom')
    expect(errorOf({ error: 'nope' })).toBe('nope')
    expect(errorOf({})).toBeUndefined()
  })
})

describe('diff row width clamping and tab expansion', () => {
  it('clamps extreme line widths to MAX_DIFF_WIDTH while preserving long code and CJK lines', () => {
    expect(MAX_DIFF_LINE_CHARS).toBe(2000)
    expect(MAX_DIFF_WIDTH).toBe(7200)
    expect(clampDiffWidth(14570, 390)).toBe(MAX_DIFF_WIDTH)
    expect(clampDiffWidth(300, 390)).toBe(390)
    expect(clampDiffWidth(1200, 390)).toBe(1200)
    expect(clampDiffWidth(5000, 390)).toBe(5000)
    expect(clampDiffWidth(2600, 2800)).toBe(2800)
    expect(clampDiffWidth(9000, 390, 4000)).toBe(4000)
    const cjk = '中'.repeat(600)
    expect(clampDiffLine(cjk)).toBe(cjk)
  })

  it('expands tabs and truncates excessively long lines', () => {
    expect(expandTabs('plain')).toBe('plain')
    expect(expandTabs('\tconst x = 1')).toBe('    const x = 1')
    const huge = 'a'.repeat(MAX_DIFF_LINE_CHARS + 500)
    const clamped = clampDiffLine(huge)
    expect(clamped.length).toBe(MAX_DIFF_LINE_CHARS)
    expect(clamped.endsWith('…')).toBe(true)
    expect(clampDiffLine('abcdef', 5)).toBe('abcd…')
  })
})

describe('unifiedFileRows, unifiedFilesRows, and splitFileRows', () => {
  const f = diffFileOf(wire)!

  it('numbers unified rows on both sides and aliases unifiedRows', () => {
    const rows = unifiedFileRows(f)
    expect(unifiedRows(f)).toEqual(rows)
    expect(rows[0]).toMatchObject({ type: 'hunk', hunk: 0, label: '@@ -10,5 +10,6 @@', hidden: 9 })
    const lines = rows.filter((r) => r.type === 'line')
    expect(lines.map((r) => [r.kind, r.oldLine, r.newLine, r.hunk, r.index])).toEqual([
      ['context', 10, 10, 0, 0],
      ['remove', 11, undefined, 0, 1],
      ['remove', 12, undefined, 0, 2],
      ['add', undefined, 11, 0, 3],
      ['add', undefined, 12, 0, 4],
      ['add', undefined, 13, 0, 5],
      ['context', 13, 14, 0, 6],
    ])
  })

  it('computes hidden gaps across multiple hunks', () => {
    const multi = diffFileOf({
      path: 'src/multi.ts',
      hunks: [
        { oldStart: 3, oldCount: 2, newStart: 3, newCount: 2, lines: [{ type: 'context', content: 'x' }] },
        { oldStart: 12, oldCount: 1, newStart: 12, newCount: 1, lines: [{ type: 'context', content: 'y' }] },
      ],
    })!
    const hunks = unifiedFileRows(multi).filter((r) => r.type === 'hunk')
    expect(hunks.map((h) => h.hidden)).toEqual([2, 7])
  })

  it('builds multi-file unified rows with file headers, status notes, and clamped lines', () => {
    const huge = 'a'.repeat(MAX_DIFF_LINE_CHARS + 500)
    const files: DiffFile[] = [
      {
        path: 'src/minified.js',
        isNew: false,
        isDeleted: false,
        status: 'modified',
        additions: 1,
        deletions: 0,
        hunks: [
          {
            oldStart: 1,
            oldCount: 0,
            newStart: 1,
            newCount: 1,
            lines: [{ kind: 'add', content: `\t${huge}` }],
          },
        ],
      },
      {
        path: 'assets/logo.png',
        isNew: true,
        isDeleted: false,
        status: 'binary',
        additions: 0,
        deletions: 0,
        hunks: [],
      },
      {
        path: 'dist/bundle.js',
        isNew: false,
        isDeleted: false,
        status: 'too_large',
        additions: 0,
        deletions: 0,
        hunks: [],
      },
    ]
    const notes = { binary: 'Binary file', tooLarge: 'Diff too large' }
    const rows = unifiedFilesRows(files, true, notes)
    expect(rows.map((r) => [r.type, r.key])).toEqual([
      ['file', 'f0'],
      ['hunk', 'h0:0'],
      ['line', 'l0:0:0'],
      ['file', 'f1'],
      ['note', 'n1'],
      ['file', 'f2'],
      ['note', 'n2'],
    ])
    const lineRow = rows[2]
    expect(lineRow.type).toBe('line')
    if (lineRow.type === 'line') {
      expect(lineRow.content.startsWith('    aaaa')).toBe(true)
      expect(lineRow.content.length).toBe(MAX_DIFF_LINE_CHARS)
      expect(lineRow.content.includes('\t')).toBe(false)
      expect(lineRow.oldLine).toBeUndefined()
      expect(lineRow.newLine).toBe(1)
    }
    expect(rows[4]).toEqual({ type: 'note', key: 'n1', text: 'Binary file' })
    expect(rows[6]).toEqual({ type: 'note', key: 'n2', text: 'Diff too large' })

    const headless = unifiedFilesRows([f], false, notes)
    expect(headless.some((r) => r.type === 'file')).toBe(false)
    expect(headless[0]).toEqual({ type: 'hunk', key: 'h0:0', label: '@@ -10,5 +10,6 @@', hidden: 9 })
  })

  it('pairs removed with added lines in splitFileRows and aliases splitRows', () => {
    const all = splitFileRows(f)
    expect(splitRows(f)).toEqual(all)
    const rows = all.filter((r) => r.type === 'pair')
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
    const rows = splitFileRows(g).filter((r) => r.type === 'pair')
    expect(rows.map((r) => [r.old?.content ?? null, r.new?.content ?? null])).toEqual([
      [null, 'n'],
      ['o', null],
      ['p', null],
    ])
  })

  it('gives each side its text and source line indices', () => {
    expect(sideText(f.hunks[0], 'new')).toEqual({ code: 'a\nB\nC\nD\ne', map: [0, 3, 4, 5, 6] })
    expect(sideText(f.hunks[0], 'old')).toEqual({ code: 'a\nb\nc\ne', map: [0, 1, 2, 6] })
  })

  it('detects one-sided files', () => {
    expect(oneSided(f)).toBe(false)
    expect(oneSided({ ...f, isNew: true })).toBe(true)
    expect(oneSided({ ...f, isDeleted: true })).toBe(true)
    expect(oneSided({ ...f, additions: 0 })).toBe(true)
    expect(oneSided({ ...f, deletions: 0 })).toBe(true)
  })
})

describe('wordSpans and wordMarks', () => {
  it('marks the words that changed', () => {
    const [a, b] = wordSpans("const host = 'localhost'", "const host = '127.0.0.1'")
    expect(a.map(([from, to]) => "const host = 'localhost'".slice(from, to))).toEqual(['localhost'])
    expect(b.map(([from, to]) => "const host = '127.0.0.1'".slice(from, to))).toEqual(['127.0.0.1'])
  })

  it('marks only what was added', () => {
    const [a, b] = wordSpans('const port = 3000', 'const port = Number(process.env.PORT ?? 3000)')
    expect(a).toEqual([])
    expect(b.map(([from, to]) => 'const port = Number(process.env.PORT ?? 3000)'.slice(from, to))).toEqual([
      'Number(process.env.PORT ??',
      ')',
    ])
  })

  it('marks nothing when the whole line changed or either line is empty', () => {
    expect(wordSpans('alpha beta', 'gamma delta')).toEqual([[], []])
    expect(wordSpans('', 'non-empty')).toEqual([[], []])
    expect(wordSpans('non-empty', '')).toEqual([[], []])
  })

  it('indexes inline word marks across paired remove/add lines in a diff file', () => {
    const file = diffFileOf({
      path: 'src/cfg.ts',
      hunks: [
        {
          oldStart: 1,
          oldCount: 3,
          newStart: 1,
          newCount: 4,
          lines: [
            { type: 'context', content: 'export const cfg = {' },
            { type: 'remove', content: "  host: 'localhost'," },
            { type: 'add', content: "  host: '127.0.0.1'," },
            { type: 'add', content: '  debug: true,' },
            { type: 'context', content: '}' },
          ],
        },
      ],
    })!
    const marks = wordMarks(file)
    expect([...marks.keys()]).toEqual(['0:1', '0:2'])
    expect(marks.get('0:1')?.map(([s, e]) => file.hunks[0].lines[1].content.slice(s, e))).toEqual(['localhost'])
    expect(marks.get('0:2')?.map(([s, e]) => file.hunks[0].lines[2].content.slice(s, e))).toEqual(['127.0.0.1'])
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

  it('formats a single file review sorted by start line', () => {
    expect(
      reviewMessage(
        [c({ start: 12, end: 12, text: ' rename this ' }), c({ start: 3, end: 5, side: 'old', text: 'why?' })],
        'Looks good otherwise',
      ),
    ).toBe('Review of `a.ts`:\n\n- lines 3–5 (old): why?\n- line 12: rename this\n\nLooks good otherwise')
  })

  it('groups comments by file across multiple files', () => {
    expect(reviewMessage([c({}), c({ path: 'b.ts', start: 1, end: 1, text: 'x' })], '')).toBe(
      'Review of the uncommitted changes:\n\n`a.ts`\n- line 3: hm\n\n`b.ts`\n- line 1: x',
    )
  })

  it('sends a note alone with or without an explicit path', () => {
    expect(reviewMessage([], '  tidy up  ')).toBe('Review of the uncommitted changes:\n\ntidy up')
    expect(reviewMessage([], '  tidy up  ', 'src/app.ts')).toBe('Review of `src/app.ts`:\n\ntidy up')
  })
})
