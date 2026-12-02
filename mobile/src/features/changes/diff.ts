// A checkout's changed files as the service sends them
// (`subscribe_checkout_diff_response`, `checkout_diff_update`), a unified
// patch (`gh pr diff`) read into the same files, and the rows a unified
// diff is drawn with. As the Mac app's `features/review/diff.ts`.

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
          const kind = str((l as Json).type)
          if (kind !== 'add' && kind !== 'remove' && kind !== 'context') return null
          return { kind, content: str((l as Json).content) ?? '' }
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
  return files.reduce((n, f) => ({ additions: n.additions + f.additions, deletions: n.deletions + f.deletions }), {
    additions: 0,
    deletions: 0,
  })
}

/** A file's letter in the list: Added, Deleted, Renamed, Modified. */
export function badgeOf(f: DiffFile): 'A' | 'D' | 'R' | 'M' {
  if (f.isNew) return 'A'
  if (f.isDeleted) return 'D'
  if (f.oldPath && f.oldPath !== f.path) return 'R'
  return 'M'
}

export function splitPath(path: string): { name: string; dir: string } {
  const i = path.lastIndexOf('/')
  return i < 0 ? { name: path, dir: '' } : { name: path.slice(i + 1), dir: path.slice(0, i) }
}

/** A unified diff (`gh pr diff`) as files. */
export function parsePatch(patch: string): DiffFile[] {
  const files: DiffFile[] = []
  let file: DiffFile | null = null
  let hunk: DiffHunk | null = null
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line)
      file = {
        path: m?.[2] ?? line.slice(11),
        oldPath: m?.[1],
        isNew: false,
        isDeleted: false,
        additions: 0,
        deletions: 0,
        status: 'ok',
        hunks: [],
      }
      files.push(file)
      hunk = null
    } else if (!file) {
      continue
    } else if (!hunk && line.startsWith('new file')) file.isNew = true
    else if (!hunk && line.startsWith('deleted file')) file.isDeleted = true
    else if (!hunk && line.startsWith('Binary files')) file.status = 'binary'
    else if (line.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      hunk = {
        oldStart: Number(m?.[1] ?? 0),
        oldCount: Number(m?.[2] ?? 1),
        newStart: Number(m?.[3] ?? 0),
        newCount: Number(m?.[4] ?? 1),
        lines: [],
      }
      file.hunks.push(hunk)
    } else if (hunk) {
      if (line.startsWith('+')) {
        hunk.lines.push({ kind: 'add', content: line.slice(1) })
        file.additions++
      } else if (line.startsWith('-')) {
        hunk.lines.push({ kind: 'remove', content: line.slice(1) })
        file.deletions++
      } else if (line.startsWith(' ')) hunk.lines.push({ kind: 'context', content: line.slice(1) })
    }
  }
  return files
}

// ---------------------------------------------------------------------------
// Rows

export type DiffRow =
  | { type: 'file'; key: string; file: DiffFile }
  | { type: 'hunk'; key: string; label: string; hidden: number }
  | { type: 'line'; key: string; kind: LineKind; content: string; oldLine?: number; newLine?: number }
  | { type: 'note'; key: string; text: string }

/** `@@ -12,7 +12,9 @@` */
export const hunkLabel = (h: DiffHunk): string => `@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`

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
    file.hunks.forEach((h, hi) => {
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
