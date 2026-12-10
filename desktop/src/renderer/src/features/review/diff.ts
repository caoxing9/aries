// A checkout's changed files as the service sends them
// (`subscribe_checkout_diff_response`, `checkout_diff_update`,
// `checkout.commits.file_diff.response`), and the rows a diff is drawn
// with: one column (unified) or old beside new (split). Pure: tested in
// `diff.test.ts`.

import { type DiffFile, type DiffHunk, hunkLabel, type LineKind } from '@aries/core/diffView'

export {
  type DiffFile,
  diffFileOf,
  type DiffHunk,
  type DiffLine,
  type DiffSet,
  diffSetOf,
  errorOf,
  hunkLabel,
  type LineKind,
  totals,
} from '@aries/core/diffView'

// ---------------------------------------------------------------------------
// Rows

/** One side of a line: its number in that version of the file. */
export type Side = 'old' | 'new'

export interface UnifiedRow {
  type: 'line'
  kind: LineKind
  content: string
  oldLine?: number
  newLine?: number
  /** Index of the hunk, and of the line in it: what highlighting is keyed by. */
  hunk: number
  index: number
}

export interface HunkHeader {
  type: 'hunk'
  hunk: number
  /** `@@ -12,7 +12,9 @@` */
  label: string
  /** Lines between the last hunk and this one that are not shown. */
  hidden: number
}

export function unifiedRows(file: DiffFile): (UnifiedRow | HunkHeader)[] {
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

/**
 * Old beside new: context on both sides; within a change, removed lines
 * paired with the added lines after them, one for one, the longer side's
 * rest beside nothing.
 */
export function splitRows(file: DiffFile): (SplitRow | HunkHeader)[] {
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
        // A removal after additions starts a new change.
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

/** Split means something only with both sides. */
export function oneSided(file: DiffFile): boolean {
  return file.isNew || file.isDeleted || file.additions === 0 || file.deletions === 0
}

/**
 * Each hunk's text on one side (context and that side's lines), for the
 * highlighter: line `i` of the result is the hunk's `map[i]`-th line.
 */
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

export function splitPath(path: string): { name: string; dir: string } {
  const i = path.lastIndexOf('/')
  return i < 0 ? { name: path, dir: '' } : { name: path.slice(i + 1), dir: path.slice(0, i) }
}

// ---------------------------------------------------------------------------
// Words changed within a line

/** A span of a line's characters: [from, to). */
export type Span = [number, number]

const TOKEN = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu

/**
 * What changed between a removed line and the added line beside it, word by
 * word (the longest common run of words kept): the spans of `a` gone and of
 * `b` new. Nothing when the lines share too little to say (all of it
 * changed) or are too long to compare.
 */
export function wordSpans(a: string, b: string): [Span[], Span[]] {
  const ta = a.match(TOKEN) ?? []
  const tb = b.match(TOKEN) ?? []
  const n = ta.length
  const m = tb.length
  if (!n || !m) return [[], []]

  // Strip identical leading and trailing tokens so the LCS runs only on the differing middle.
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
    // Flat LCS table over only the middle slice.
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
    // Blanks at a span's edges are not what changed.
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
  // Hardly anything in common: the whole line changed, nothing to point at.
  if (changed(sa, a.length) > 0.7 && changed(sb, b.length) > 0.7) return [[], []]
  return [sa, sb]
}

/**
 * Each changed line's changed words, by `hunk:index`: within a change, the
 * removed lines paired one for one with the added lines after them.
 */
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

// ---------------------------------------------------------------------------
// Review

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

export function rangeLabel(c: Pick<LineComment, 'start' | 'end'>): string {
  return c.start === c.end ? `Line ${c.start}` : `Lines ${c.start}–${c.end}`
}

/**
 * The review as one message to the agent:
 * "Review of `path`:" (or "the uncommitted changes" across files), each
 * comment a bullet with its lines, then the note.
 */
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

/** What a commit made of nothing says: "Update a.ts", "Update a.ts and 2 more files". */
export function defaultCommitMessage(files: DiffFile[]): string {
  if (!files.length) return 'Update'
  const names = files.map((f) => splitPath(f.path).name)
  const verb = files.every((f) => f.isNew) ? 'Add' : files.every((f) => f.isDeleted) ? 'Remove' : 'Update'
  if (names.length === 1) return `${verb} ${names[0]}`
  if (names.length === 2) return `${verb} ${names[0]} and ${names[1]}`
  return `${verb} ${names[0]} and ${names.length - 1} more files`
}
