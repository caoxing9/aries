// Checkout changed files (`subscribe_checkout_diff_response`, `checkout_diff_update`),
// unified patch parsing (`gh pr diff`), and shared helpers for Desktop and Mobile.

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

/** `@@ -12,7 +12,9 @@` */
export const hunkLabel = (h: DiffHunk): string => `@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`

/** A unified diff (`gh pr diff`) as files. */
export function parsePatch(patch: string): DiffFile[] {
  const files: DiffFile[] = []
  let file: DiffFile | null = null
  let hunk: DiffHunk | null = null
  let oldRem = 0
  let newRem = 0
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
      oldRem = 0
      newRem = 0
    } else if (!file) {
      continue
    } else if (!hunk && line.startsWith('new file')) file.isNew = true
    else if (!hunk && line.startsWith('deleted file')) file.isDeleted = true
    else if (!hunk && line.startsWith('Binary files')) file.status = 'binary'
    else if (line.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      const oldCount = Number(m?.[2] ?? 1)
      const newCount = Number(m?.[4] ?? 1)
      hunk = {
        oldStart: Number(m?.[1] ?? 0),
        oldCount,
        newStart: Number(m?.[3] ?? 0),
        newCount,
        lines: [],
      }
      oldRem = oldCount
      newRem = newCount
      file.hunks.push(hunk)
    } else if (hunk && (oldRem > 0 || newRem > 0)) {
      if (line.startsWith('+')) {
        hunk.lines.push({ kind: 'add', content: line.slice(1) })
        file.additions++
        if (newRem > 0) newRem--
      } else if (line.startsWith('-')) {
        hunk.lines.push({ kind: 'remove', content: line.slice(1) })
        file.deletions++
        if (oldRem > 0) oldRem--
      } else if (line.startsWith(' ')) {
        hunk.lines.push({ kind: 'context', content: line.slice(1) })
        if (oldRem > 0) oldRem--
        if (newRem > 0) newRem--
      }
    }
  }
  return files
}
