import { describe, expect, it } from 'vitest'
import { classifyUnifiedDiff, countUnifiedDiff, diffEntriesOf, editCountsOf, lineCount, unifiedDiffLines } from './diff'

describe('diff', () => {
  it('counts logical lines without overcounting trailing newlines', () => {
    expect(lineCount(undefined)).toBe(0)
    expect(lineCount('')).toBe(0)
    expect(lineCount('a')).toBe(1)
    expect(lineCount('a\n')).toBe(1)
    expect(lineCount('a\nb\n')).toBe(2)
    expect(lineCount('a\r\nb\r\n')).toBe(2)
    expect(lineCount('\n')).toBe(1)
  })

  it('diffs full-file old/new text accurately instead of counting the entire file', () => {
    const oldLines = Array.from({ length: 1200 }, (_, i) => `line ${i + 1}`)
    const newLines = oldLines.slice()
    newLines[600] = 'line 601 edited'
    newLines.splice(601, 0, 'inserted A', 'inserted B')
    const oldText = `${oldLines.join('\n')}\n`
    const newText = `${newLines.join('\n')}\n`

    const { lines, added, removed } = unifiedDiffLines(oldText, newText)
    expect([added, removed]).toEqual([3, 1])
    expect(lines.length).toBeLessThan(15)
    expect(lines[0]).toBe('@@ -598,7 +598,9 @@')
    expect(lines).toContain('-line 601')
    expect(lines).toContain('+line 601 edited')
    expect(lines).toContain('+inserted A')

    const detail = { type: 'edit', filePath: '/w/big.ts', oldString: oldText, newString: newText }
    expect(editCountsOf(detail, 'edit')).toEqual([3, 1])
    const entries = diffEntriesOf(detail)
    expect(entries.filter((e) => e.kind === 'add')).toHaveLength(3)
    expect(entries.filter((e) => e.kind === 'del')).toHaveLength(1)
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
    expect(classified[8].kind).toBe('meta')
    expect(classified[9].kind).toBe('meta')
    expect(classified[11]).toEqual({ kind: 'del', text: '----' })
    expect(classified[12]).toEqual({ kind: 'add', text: '++++' })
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
  })

  it('produces consistent unified diffs and counts across varied multi-hunk inputs', () => {
    const alphabet = ['a', 'b', 'c', '+++x', '---y', '']
    let seed = 0x12345678
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed
    }
    for (let trial = 0; trial < 200; trial++) {
      const n = next() % 20
      const m = next() % 20
      const aLines = Array.from({ length: n }, () => alphabet[next() % alphabet.length])
      const bLines = Array.from({ length: m }, () => alphabet[next() % alphabet.length])
      const oldText = aLines.length ? `${aLines.join('\n')}\n` : ''
      const newText = bLines.length ? `${bLines.join('\n')}\n` : ''
      const { lines, added, removed } = unifiedDiffLines(oldText, newText)
      expect(countUnifiedDiff(lines.join('\n'))).toEqual([added, removed])
      expect(added - removed).toBe(m - n)
    }
  })

  it('reuses unified cache across editCountsOf and diffEntriesOf and falls back cleanly past MYERS_MAX_D', () => {
    const oldLines = Array.from({ length: 120 }, (_, i) => `row-${i}`)
    const newLines = oldLines.slice()
    newLines[10] = 'row-10-changed'
    newLines.splice(50, 2)
    newLines.splice(90, 0, 'added-a', 'added-b', 'added-c')
    const oldText = `${oldLines.join('\n')}\n`
    const newText = `${newLines.join('\n')}\n`

    const d1 = { type: 'edit', filePath: '/a.ts', oldString: oldText, newString: newText }
    const d2 = { type: 'edit', filePath: '/a.ts', oldString: oldText, newString: newText }
    const countsFirst = editCountsOf(d1, 'edit')
    const entriesAfterCounts = diffEntriesOf(d1)
    const entriesFirst = diffEntriesOf(d2)
    const countsAfterEntries = editCountsOf(d2, 'edit')

    expect(countsFirst).toEqual([4, 3])
    expect(countsAfterEntries).toEqual(countsFirst)
    expect(entriesAfterCounts).toEqual(entriesFirst)
    expect(entriesAfterCounts).toEqual(classifyUnifiedDiff(unifiedDiffLines(oldText, newText).lines))

    const aHuge = Array.from({ length: 800 }, (_, i) => `old-${i}`).join('\n') + '\n'
    const bHuge = Array.from({ length: 800 }, (_, i) => `new-${i}`).join('\n') + '\n'
    const fallback = unifiedDiffLines(aHuge, bHuge)
    expect([fallback.added, fallback.removed]).toEqual([800, 800])
    expect(countUnifiedDiff(fallback.lines.join('\n'))).toEqual([800, 800])
  })
})
