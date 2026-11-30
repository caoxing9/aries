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
export function reviewMessage(comments: LineComment[], note: string): string {
  const paths = [...new Set(comments.map((c) => c.path))]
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
