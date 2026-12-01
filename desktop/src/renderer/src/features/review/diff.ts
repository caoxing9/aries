// A checkout's changed files as the service sends them
// (`subscribe_checkout_diff_response`, `checkout_diff_update`,
// `checkout.commits.file_diff.response`), and the rows a diff is drawn
// with: one column (unified) or old beside new (split). Pure: tested in
// `diff.test.ts`.

type Json = Record<string, unknown>

export type LineKind = 'add' | 'remove' | 'context'

export interface DiffLine {
  kind: LineKind
  content: string
}

export interface DiffHunk {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  lines: DiffLine[]
}

export interface DiffFile {
  path: string
  oldPath?: string
  isNew: boolean
  isDeleted: boolean
  additions: number
  deletions: number
  /** `ok`, or why there are no lines: `too_large` | `binary`. */
  status: string
  hunks: DiffHunk[]
}

export interface DiffSet {
  files: DiffFile[]
  /** More files than the service lists. */
  tooLarge: boolean
  error?: string
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

export function diffFileOf(v: unknown): DiffFile | null {
  const o = v as Json | null
  const path = str(o?.path)
  if (!o || !path) return null
  const hunks = (Array.isArray(o.hunks) ? o.hunks : []).map((h): DiffHunk => {
    const hj = h as Json
    return {
      oldStart: num(hj.oldStart),
      oldCount: num(hj.oldCount),
      newStart: num(hj.newStart),
      newCount: num(hj.newCount),
      lines: (Array.isArray(hj.lines) ? hj.lines : [])
        .map((l): DiffLine | null => {
          const t = str((l as Json).type)
          if (t !== 'add' && t !== 'remove' && t !== 'context') return null
          return { kind: t, content: str((l as Json).content) ?? '' }
        })
        .filter((l): l is DiffLine => !!l),
    }
  })
  return {
    path,
    oldPath: str(o.oldPath),
    isNew: o.isNew === true,
    isDeleted: o.isDeleted === true,
    additions: num(o.additions),
    deletions: num(o.deletions),
    status: str(o.status) ?? 'ok',
    hunks,
  }
}

/** The service's answer about an error: a string, or `{message}`. */
export function errorOf(payload: Json): string | undefined {
  const e = payload.error
  if (typeof e === 'string') return e
  if (e && typeof e === 'object') return str((e as Json).message) ?? JSON.stringify(e)
  return undefined
}

export function diffSetOf(payload: Json): DiffSet {
  return {
    files: (Array.isArray(payload.files) ? payload.files : []).map(diffFileOf).filter((f): f is DiffFile => !!f),
    tooLarge: payload.diffTooLarge === true,
    error: errorOf(payload),
  }
}

export function totals(files: DiffFile[]): { additions: number; deletions: number } {
  return files.reduce((t, f) => ({ additions: t.additions + f.additions, deletions: t.deletions + f.deletions }), {
    additions: 0,
    deletions: 0,
  })
}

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

export function hunkLabel(h: DiffHunk): string {
  return `@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`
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
  if (!ta.length || !tb.length || ta.length * tb.length > 160_000) return [[], []]
  // LCS table, from the end.
  const n = ta.length
  const m = tb.length
  const table: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i][j] = ta[i] === tb[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
    }
  }
  const keptA = new Array<boolean>(n).fill(false)
  const keptB = new Array<boolean>(m).fill(false)
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (ta[i] === tb[j]) {
      keptA[i++] = true
      keptB[j++] = true
    } else if (table[i + 1][j] >= table[i][j + 1]) i++
    else j++
  }
  const spans = (tokens: string[], kept: boolean[]): Span[] => {
    const out: Span[] = []
    let at = 0
    tokens.forEach((tok, k) => {
      const end = at + tok.length
      if (!kept[k]) {
        const last = out[out.length - 1]
        if (last && last[1] === at) last[1] = end
        else out.push([at, end])
      }
      at = end
    })
    // Blanks at a span's edges are not what changed.
    return out
      .map(([from, to]): Span => {
        const text = tokens.join('')
        while (from < to && /\s/.test(text[from])) from++
        while (to > from && /\s/.test(text[to - 1])) to--
        return [from, to]
      })
      .filter(([from, to]) => to > from)
  }
  const sa = spans(ta, keptA)
  const sb = spans(tb, keptB)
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
 * The review as one message to the agent, as the NSH app words it:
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
