import { type DiffFile, type DiffHunk, hunkLabel, type LineKind } from '@aries/core/diffView'

export { badgeOf, type DiffFile, diffFileOf, diffSetOf, parsePatch, splitPath, totals } from '@aries/core/diffView'

export const MAX_DIFF_LINE_CHARS = 2000
export const MAX_DIFF_WIDTH = 7200

export const expandTabs = (s: string): string => (s.includes('\t') ? s.replace(/\t/g, '    ') : s)

export function clampDiffLine(s: string, maxChars = MAX_DIFF_LINE_CHARS): string {
  const expanded = expandTabs(s)
  return expanded.length > maxChars ? `${expanded.slice(0, maxChars - 1)}…` : expanded
}

export function clampDiffWidth(measuredWidth: number, screenWidth: number, maxWidth = MAX_DIFF_WIDTH): number {
  const cap = Math.max(screenWidth, maxWidth)
  return Math.min(Math.max(screenWidth, measuredWidth), cap)
}

export type DiffRow =
  | { type: 'file'; key: string; file: DiffFile }
  | { type: 'hunk'; key: string; label: string; hidden: number }
  | { type: 'line'; key: string; kind: LineKind; content: string; oldLine?: number; newLine?: number }
  | { type: 'note'; key: string; text: string }

export function unifiedRows(files: DiffFile[], heads: boolean, notes: { binary: string; tooLarge: string }): DiffRow[] {
  const rows: DiffRow[] = []
  files.forEach((file, fi) => {
    if (heads) rows.push({ type: 'file', key: `f${fi}`, file })
    if (file.status === 'binary' || file.status === 'too_large') {
      rows.push({ type: 'note', key: `n${fi}`, text: file.status === 'binary' ? notes.binary : notes.tooLarge })
      return
    }
    let lastOldEnd = 1
    file.hunks.forEach((h: DiffHunk, hi) => {
      rows.push({
        type: 'hunk',
        key: `h${fi}:${hi}`,
        label: hunkLabel(h),
        hidden: Math.max(0, h.oldStart - lastOldEnd),
      })
      let oldLine = h.oldStart
      let newLine = h.newStart
      h.lines.forEach((l, li) => {
        rows.push({
          type: 'line',
          key: `l${fi}:${hi}:${li}`,
          kind: l.kind,
          content: clampDiffLine(l.content),
          oldLine: l.kind !== 'add' ? oldLine++ : undefined,
          newLine: l.kind !== 'remove' ? newLine++ : undefined,
        })
      })
      lastOldEnd = h.oldStart + h.oldCount
    })
  })
  return rows
}
