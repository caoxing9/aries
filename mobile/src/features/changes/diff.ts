// Checkout diff models & patch parsing shared via @aries/core/diffView, plus mobile unifiedRows.
import { type DiffFile, type DiffHunk, hunkLabel, type LineKind } from '@aries/core/diffView'

export {
  badgeOf,
  type DiffFile,
  diffFileOf,
  type DiffHunk,
  type DiffLine,
  type DiffSet,
  diffSetOf,
  errorOf,
  hunkLabel,
  type LineKind,
  parsePatch,
  splitPath,
  totals,
} from '@aries/core/diffView'

export type DiffRow =
  | { type: 'file'; key: string; file: DiffFile }
  | { type: 'hunk'; key: string; label: string; hidden: number }
  | { type: 'line'; key: string; kind: LineKind; content: string; oldLine?: number; newLine?: number }
  | { type: 'note'; key: string; text: string }

/**
 * The files' rows, one column: each hunk's head (the lines skipped before
 * it), then its lines with their numbers on either side. `heads`: a row
 * naming each file first (a pull request's several files).
 */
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
          content: l.content,
          oldLine: l.kind !== 'add' ? oldLine++ : undefined,
          newLine: l.kind !== 'remove' ? newLine++ : undefined,
        })
      })
      lastOldEnd = h.oldStart + h.oldCount
    })
  })
  return rows
}
