import { type DiffFile, type DiffHunk, hunkLabel, type LineKind } from './diffView'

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
  splitPath,
  totals,
} from './diffView'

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

export type Side = 'old' | 'new'

export interface UnifiedRow {
  type: 'line'
  kind: LineKind
  content: string
  oldLine?: number
  newLine?: number
  hunk: number
  index: number
}

export interface HunkHeader {
  type: 'hunk'
  hunk: number
  label: string
  hidden: number
}

export function unifiedFileRows(file: DiffFile): (UnifiedRow | HunkHeader)[] {
  const rows: (UnifiedRow | HunkHeader)[] = []
  let lastOldEnd = 1
  file.hunks.forEach((h, hi) => {
    rows.push({ type: 'hunk', hunk: hi, label: hunkLabel(h), hidden: Math.max(0, h.oldStart - lastOldEnd) })
    let oldLine = h.oldStart
    let newLine = h.newStart
    h.lines.forEach((l, li) => {
      const row: UnifiedRow = { type: 'line', kind: l.kind, content: l.content, hunk: hi, index: li }
      if (l.kind !== 'add') row.oldLine = oldLine++
      if (l.kind !== 'remove') row.newLine = newLine++
      rows.push(row)
    })
    lastOldEnd = h.oldStart + h.oldCount
  })
  return rows
}

export interface DiffNotes {
  binary: string
  tooLarge: string
}

export type DiffRow =
  | { type: 'file'; key: string; file: DiffFile }
  | { type: 'hunk'; key: string; label: string; hidden: number }
  | { type: 'line'; key: string; kind: LineKind; content: string; oldLine?: number; newLine?: number }
  | { type: 'note'; key: string; text: string }

export function unifiedFilesRows(files: DiffFile[], heads: boolean, notes: DiffNotes): DiffRow[] {
  const rows: DiffRow[] = []
  files.forEach((file, fi) => {
    if (heads) rows.push({ type: 'file', key: `f${fi}`, file })
    if (file.status === 'binary' || file.status === 'too_large') {
      rows.push({ type: 'note', key: `n${fi}`, text: file.status === 'binary' ? notes.binary : notes.tooLarge })
      return
    }
    for (const row of unifiedFileRows(file)) {
      if (row.type === 'hunk') {
        rows.push({
          type: 'hunk',
          key: `h${fi}:${row.hunk}`,
          label: row.label,
          hidden: row.hidden,
        })
      } else {
        rows.push({
          type: 'line',
          key: `l${fi}:${row.hunk}:${row.index}`,
          kind: row.kind,
          content: clampDiffLine(row.content),
          oldLine: row.oldLine,
          newLine: row.newLine,
        })
      }
    }
  })
  return rows
}

export interface SplitCell {
  kind: LineKind
  content: string
  line: number
  hunk: number
  index: number
}

export interface SplitRow {
  type: 'pair'
  old?: SplitCell
  new?: SplitCell
}

export function splitFileRows(file: DiffFile): (SplitRow | HunkHeader)[] {
  const rows: (SplitRow | HunkHeader)[] = []
  let lastOldEnd = 1
  file.hunks.forEach((h, hi) => {
    rows.push({ type: 'hunk', hunk: hi, label: hunkLabel(h), hidden: Math.max(0, h.oldStart - lastOldEnd) })
    let oldLine = h.oldStart
    let newLine = h.newStart
    let removed: SplitCell[] = []
    let added: SplitCell[] = []
    const flush = () => {
      for (let i = 0; i < Math.max(removed.length, added.length); i++) {
        rows.push({ type: 'pair', old: removed[i], new: added[i] })
      }
      removed = []
      added = []
    }
    h.lines.forEach((l, li) => {
      if (l.kind === 'context') {
        flush()
        rows.push({
          type: 'pair',
          old: { kind: 'context', content: l.content, line: oldLine++, hunk: hi, index: li },
          new: { kind: 'context', content: l.content, line: newLine++, hunk: hi, index: li },
        })
      } else if (l.kind === 'remove') {
        if (added.length) flush()
        removed.push({ kind: 'remove', content: l.content, line: oldLine++, hunk: hi, index: li })
      } else {
        added.push({ kind: 'add', content: l.content, line: newLine++, hunk: hi, index: li })
      }
    })
    flush()
    lastOldEnd = h.oldStart + h.oldCount
  })
  return rows
}

export { splitFileRows as splitRows, unifiedFileRows as unifiedRows }

export function oneSided(file: DiffFile): boolean {
  return file.isNew || file.isDeleted || file.additions === 0 || file.deletions === 0
}

export function sideText(hunk: DiffHunk, side: Side): { code: string; map: number[] } {
  const lines: string[] = []
  const map: number[] = []
  hunk.lines.forEach((l, i) => {
    if (l.kind === 'context' || (side === 'new' ? l.kind === 'add' : l.kind === 'remove')) {
      lines.push(l.content)
      map.push(i)
    }
  })
  return { code: lines.join('\n'), map }
}

export type Span = [number, number]

const TOKEN = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu

export function wordSpans(a: string, b: string): [Span[], Span[]] {
  const ta = a.match(TOKEN) ?? []
  const tb = b.match(TOKEN) ?? []
  const n = ta.length
  const m = tb.length
  if (!n || !m) return [[], []]

  let prefix = 0
  while (prefix < n && prefix < m && ta[prefix] === tb[prefix]) prefix++
  let suffix = 0
  while (suffix + prefix < n && suffix + prefix < m && ta[n - 1 - suffix] === tb[m - 1 - suffix]) suffix++

  const midN = n - prefix - suffix
  const midM = m - prefix - suffix
  if (midN * midM > 160_000) return [[], []]

  const keptA = new Uint8Array(n)
  const keptB = new Uint8Array(m)
  for (let k = 0; k < prefix; k++) {
    keptA[k] = 1
    keptB[k] = 1
  }
  for (let k = 0; k < suffix; k++) {
    keptA[n - 1 - k] = 1
    keptB[m - 1 - k] = 1
  }

  if (midN > 0 && midM > 0) {
    const cols = midM + 1
    const table = new Uint16Array((midN + 1) * cols)
    for (let i = midN - 1; i >= 0; i--) {
      const rowOff = i * cols
      const nextOff = rowOff + cols
      const tokA = ta[prefix + i]
      for (let j = midM - 1; j >= 0; j--) {
        if (tokA === tb[prefix + j]) {
          table[rowOff + j] = table[nextOff + j + 1] + 1
        } else {
          const down = table[nextOff + j]
          const right = table[rowOff + j + 1]
          table[rowOff + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    while (i < midN && j < midM) {
      if (ta[prefix + i] === tb[prefix + j]) {
        keptA[prefix + i] = 1
        keptB[prefix + j] = 1
        i++
        j++
      } else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) i++
      else j++
    }
  }

  const spans = (tokens: string[], kept: Uint8Array, text: string): Span[] => {
    const out: Span[] = []
    let at = 0
    for (let k = 0; k < tokens.length; k++) {
      const end = at + tokens[k].length
      if (!kept[k]) {
        const last = out[out.length - 1]
        if (last && last[1] === at) last[1] = end
        else out.push([at, end])
      }
      at = end
    }
    const trimmed: Span[] = []
    for (let k = 0; k < out.length; k++) {
      let [from, to] = out[k]
      while (from < to && /\s/.test(text[from])) from++
      while (to > from && /\s/.test(text[to - 1])) to--
      if (to > from) trimmed.push([from, to])
    }
    return trimmed
  }
  const sa = spans(ta, keptA, a)
  const sb = spans(tb, keptB, b)
  const changed = (list: Span[], len: number) => list.reduce((t, [f, e]) => t + e - f, 0) / Math.max(1, len)
  if (changed(sa, a.length) > 0.7 && changed(sb, b.length) > 0.7) return [[], []]
  return [sa, sb]
}

export function wordMarks(file: DiffFile): Map<string, Span[]> {
  const marks = new Map<string, Span[]>()
  file.hunks.forEach((h, hi) => {
    let removed: number[] = []
    let added: number[] = []
    const flush = () => {
      for (let k = 0; k < Math.min(removed.length, added.length); k++) {
        const [a, b] = wordSpans(h.lines[removed[k]].content, h.lines[added[k]].content)
        if (a.length) marks.set(`${hi}:${removed[k]}`, a)
        if (b.length) marks.set(`${hi}:${added[k]}`, b)
      }
      removed = []
      added = []
    }
    h.lines.forEach((l, li) => {
      if (l.kind === 'context') flush()
      else if (l.kind === 'remove') {
        if (added.length) flush()
        removed.push(li)
      } else added.push(li)
    })
    flush()
  })
  return marks
}

export interface LineComment {
  id: string
  path: string
  side: Side
  start: number
  end: number
  text: string
}

function linesLabel(c: Pick<LineComment, 'start' | 'end' | 'side'>): string {
  const lines = c.start === c.end ? `line ${c.start}` : `lines ${c.start}–${c.end}`
  return c.side === 'old' ? `${lines} (old)` : lines
}

export function reviewMessage(comments: LineComment[], note: string, path?: string | null): string {
  const paths = comments.length ? [...new Set(comments.map((c) => c.path))] : path ? [path] : []
  const bullets = (list: LineComment[]) =>
    [...list]
      .sort((a, b) => a.start - b.start)
      .map((c) => `- ${linesLabel(c)}: ${c.text.trim()}`)
      .join('\n')
  let body: string
  let what: string
  if (paths.length === 1) {
    what = `\`${paths[0]}\``
    body = bullets(comments)
  } else {
    what = 'the uncommitted changes'
    body = paths.map((p) => `\`${p}\`\n${bullets(comments.filter((c) => c.path === p))}`).join('\n\n')
  }
  const parts = [body, note.trim()].filter(Boolean)
  return `Review of ${what}:\n\n${parts.join('\n\n')}`
}
