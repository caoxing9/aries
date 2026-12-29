import { describe, expect, it } from 'vitest'
import { classifyUnifiedDiff, countUnifiedDiff, diffEntriesOf, editCountsOf, lineCount, splitLines } from './diff'

describe('diff', () => {
  it('counts logical lines and splits lines without overcounting trailing newlines', () => {
    expect(lineCount(undefined)).toBe(0)
    expect(lineCount('')).toBe(0)
    expect(lineCount('a')).toBe(1)
    expect(lineCount('a\n')).toBe(1)
    expect(lineCount('a\nb\n')).toBe(2)
    expect(lineCount('a\r\nb\r\n')).toBe(2)
    expect(lineCount('\n')).toBe(1)

    expect(splitLines('')).toEqual([])
    expect(splitLines('a\n')).toEqual(['a'])
    expect(splitLines('a\r\nb\r\n')).toEqual(['a', 'b'])
    expect(splitLines('\n')).toEqual([''])
  })

  it('uses flat fallback without hunks when legacy servers omit unifiedDiff', () => {
    const detail = {
      type: 'edit',
      filePath: '/w/legacy.ts',
      oldString: 'old 1\r\nold 2\r\n',
      newString: 'new 1\nnew 2\nnew 3\n',
    }
    expect(editCountsOf(detail, 'edit')).toEqual([3, 2])
    expect(diffEntriesOf(detail)).toEqual([
      { kind: 'del', text: '-old 1' },
      { kind: 'del', text: '-old 2' },
      { kind: 'add', text: '+new 1' },
      { kind: 'add', text: '+new 2' },
      { kind: 'add', text: '+new 3' },
    ])

    const pureAdd = { type: 'edit', filePath: '/w/add.ts', newString: 'a\nb\n' }
    expect(editCountsOf(pureAdd, 'edit')).toEqual([2, 0])
    expect(diffEntriesOf(pureAdd)).toEqual([
      { kind: 'add', text: '+a' },
      { kind: 'add', text: '+b' },
    ])

    const pureDel = { type: 'edit', filePath: '/w/del.ts', oldString: 'x\n' }
    expect(editCountsOf(pureDel, 'edit')).toEqual([0, 1])
    expect(diffEntriesOf(pureDel)).toEqual([{ kind: 'del', text: '-x' }])

    const noOp = { type: 'edit', filePath: '/w/same.ts', oldString: 'same\n', newString: 'same\n' }
    expect(editCountsOf(noOp, 'edit')).toEqual([0, 0])
    expect(diffEntriesOf(noOp)).toEqual([])

    expect(diffEntriesOf({ type: 'edit', filePath: '/w/empty.ts' })).toEqual([])
    expect(editCountsOf({ type: 'read', filePath: '/w/a.ts', addedLines: 5, removedLines: 2 }, 'read')).toEqual([0, 0])
  })

  it('distinguishes file headers outside hunks from +++ / --- code lines inside hunks', () => {
    const diff = [
      '--- a/query.sql',
      '+++ b/query.sql',
      '@@ -1,3 +1,3 @@',
      '--- old comment',
      '----',
      ' SELECT 1;',
      '+++count;',
      '+SELECT 2;',
      '\\ No newline at end of file',
      '--- a/doc.md',
      '+++ b/doc.md',
      '@@ -1 +1 @@',
      '----',
      '++++',
    ].join('\n')

    expect(countUnifiedDiff(diff)).toEqual([3, 3])
    const classified = classifyUnifiedDiff(diff.split('\n'))
    expect(classified[0].kind).toBe('meta')
    expect(classified[1].kind).toBe('meta')
    expect(classified[3]).toEqual({ kind: 'del', text: '--- old comment' })
    expect(classified[4]).toEqual({ kind: 'del', text: '----' })
    expect(classified[6]).toEqual({ kind: 'add', text: '+++count;' })
    expect(classified[8]).toEqual({ kind: 'meta', text: '\\ No newline at end of file' })
    expect(classified[9].kind).toBe('meta')
    expect(classified[10].kind).toBe('meta')
    expect(classified[12]).toEqual({ kind: 'del', text: '----' })
    expect(classified[13]).toEqual({ kind: 'add', text: '++++' })
  })

  it('prefers precomputed addedLines/removedLines even when unifiedDiff or content is clipped', () => {
    expect(
      editCountsOf(
        { type: 'write', filePath: '/w/big.txt', content: 'clipped…', addedLines: 2500, removedLines: 0 },
        'write',
      ),
    ).toEqual([2500, 0])

    expect(
      editCountsOf(
        {
          type: 'edit',
          filePath: '/w/big.ts',
          unifiedDiff: '@@ -1,1 +1,1 @@\n-a\n+b…',
          addedLines: 420,
          removedLines: 180,
        },
        'edit',
      ),
    ).toEqual([420, 180])

    expect(
      editCountsOf(
        {
          type: 'edit',
          filePath: '/w/bad-counts.ts',
          unifiedDiff: '@@ -1,1 +1,2 @@\n-a\n+b\n+c\n',
          addedLines: -1,
          removedLines: Number.NaN,
        },
        'edit',
      ),
    ).toEqual([2, 1])
  })

  it('handles overwrite write detail carrying unifiedDiff and no-op edits', () => {
    expect(
      editCountsOf(
        {
          type: 'write',
          filePath: '/w/a.ts',
          content: 'l1\nl2\nl3\n',
          unifiedDiff: '@@ -1,3 +1,3 @@\n l1\n-old\n+l2\n l3\n',
        },
        'write',
      ),
    ).toEqual([1, 1])

    expect(
      editCountsOf({ type: 'edit', filePath: '/w/a.ts', oldString: 'same\n', newString: 'same\n' }, 'edit'),
    ).toEqual([0, 0])
    expect(editCountsOf({ type: 'edit', filePath: '/w/a.ts', unifiedDiff: '' }, 'edit')).toEqual([0, 0])
    expect(diffEntriesOf({ type: 'edit', filePath: '/w/a.ts', unifiedDiff: '' })).toEqual([])
  })

  it('reuses cached diff across editCountsOf and diffEntriesOf for unifiedDiff and flat fallback', () => {
    const unified = ['@@ -10,4 +10,5 @@', ' row-9', '-row-10', '+row-10-changed', '+added-a', ' row-11'].join('\n')

    const u1 = { type: 'edit', filePath: '/a.ts', unifiedDiff: unified }
    const u2 = { type: 'edit', filePath: '/a.ts', unifiedDiff: unified }
    expect(editCountsOf(u1, 'edit')).toEqual([2, 1])
    expect(diffEntriesOf(u1)).toEqual(classifyUnifiedDiff(splitLines(unified)))
    expect(diffEntriesOf(u2)).toEqual(diffEntriesOf(u1))
    expect(editCountsOf(u2, 'edit')).toEqual([2, 1])

    const f1 = { type: 'edit', filePath: '/b.ts', oldString: 'a\nb\n', newString: 'c\nd\ne\n' }
    const f2 = { type: 'edit', filePath: '/b.ts', oldString: 'a\nb\n', newString: 'c\nd\ne\n' }
    expect(editCountsOf(f1, 'edit')).toEqual([3, 2])
    expect(diffEntriesOf(f1)).toEqual(diffEntriesOf(f2))
    expect(editCountsOf(f2, 'edit')).toEqual([3, 2])
  })
})
