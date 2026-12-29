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
  status: string
  hunks: DiffHunk[]
}

export interface DiffSet {
  files: DiffFile[]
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

export const hunkLabel = (h: DiffHunk): string => `@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`
