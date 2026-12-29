type Json = Record<string, unknown>

export type DiffKind = 'add' | 'del' | 'hunk' | 'meta' | 'context'

export interface DiffLine {
  kind: DiffKind
  text: string
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

interface CachedDiff {
  entries: DiffLine[]
  counts: [number, number]
}

const detailDiffCache = new WeakMap<Json, CachedDiff>()
const writeCountCache = new WeakMap<Json, [number, number]>()

export function splitLines(text: string): string[] {
  if (!text) return []
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text
  const lines = trimmed.split('\n')
  if (!trimmed.includes('\r')) return lines
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.endsWith('\r')) lines[i] = line.slice(0, -1)
  }
  return lines
}

export function lineCount(text: string | undefined): number {
  if (!text) return 0
  const end = text.charCodeAt(text.length - 1) === 10 ? text.length - 1 : text.length
  let count = 1
  let at = text.indexOf('\n')
  while (at >= 0 && at < end) {
    count++
    at = text.indexOf('\n', at + 1)
  }
  return count
}

function isDiffFileHeader(line: string): boolean {
  return (
    line.startsWith('--- ') ||
    line.startsWith('+++ ') ||
    line === '---' ||
    line === '+++' ||
    line.startsWith('diff --git ') ||
    line.startsWith('index ') ||
    line.startsWith('=== ')
  )
}

export function classifyUnifiedDiff(lines: string[]): DiffLine[] {
  const out: DiffLine[] = []
  let oldRem = 0
  let newRem = 0
  let sawHunk = false
  let inUncountedHunk = false

  for (const text of lines) {
    if (text.startsWith('diff --git ')) {
      oldRem = 0
      newRem = 0
      inUncountedHunk = false
      out.push({ kind: 'meta', text })
      continue
    }
    if (oldRem > 0 || newRem > 0) {
      if (text.startsWith('\\')) {
        out.push({ kind: 'meta', text })
      } else if (text.startsWith('+')) {
        newRem = Math.max(0, newRem - 1)
        out.push({ kind: 'add', text })
      } else if (text.startsWith('-')) {
        oldRem = Math.max(0, oldRem - 1)
        out.push({ kind: 'del', text })
      } else {
        oldRem = Math.max(0, oldRem - 1)
        newRem = Math.max(0, newRem - 1)
        out.push({ kind: 'context', text })
      }
      continue
    }

    if (text.startsWith('@@')) {
      sawHunk = true
      const m = HUNK_RE.exec(text)
      if (m) {
        oldRem = m[2] !== undefined ? Number(m[2]) : 1
        newRem = m[4] !== undefined ? Number(m[4]) : 1
        inUncountedHunk = false
      } else {
        inUncountedHunk = true
      }
      out.push({ kind: 'hunk', text })
      continue
    }

    if (inUncountedHunk || !sawHunk) {
      if (text.startsWith('\\') || isDiffFileHeader(text)) {
        out.push({ kind: 'meta', text })
      } else if (text.startsWith('+')) {
        out.push({ kind: 'add', text })
      } else if (text.startsWith('-')) {
        out.push({ kind: 'del', text })
      } else {
        out.push({ kind: 'context', text })
      }
    } else {
      out.push({ kind: 'meta', text })
    }
  }

  return out
}

function countEntries(entries: DiffLine[]): [number, number] {
  let added = 0
  let removed = 0
  for (let i = 0; i < entries.length; i++) {
    const k = entries[i].kind
    if (k === 'add') added++
    else if (k === 'del') removed++
  }
  return [added, removed]
}

export function countUnifiedDiff(diff: string): [number, number] {
  return countEntries(classifyUnifiedDiff(splitLines(diff)))
}

function flatFallbackDiff(oldText: string, newText: string): CachedDiff {
  if (oldText === newText) return { entries: [], counts: [0, 0] }
  const oldLines = splitLines(oldText)
  const newLines = splitLines(newText)
  const entries: DiffLine[] = []
  for (const line of oldLines) entries.push({ kind: 'del', text: `-${line}` })
  for (const line of newLines) entries.push({ kind: 'add', text: `+${line}` })
  return { entries, counts: [newLines.length, oldLines.length] }
}

function cachedDiffFor(detail: Json): CachedDiff {
  const hit = detailDiffCache.get(detail)
  if (hit) return hit
  let result: CachedDiff
  if (typeof detail.unifiedDiff === 'string') {
    const entries = detail.unifiedDiff ? classifyUnifiedDiff(splitLines(detail.unifiedDiff)) : []
    result = { entries, counts: countEntries(entries) }
  } else if (typeof detail.oldString === 'string' || typeof detail.newString === 'string') {
    const oldText = typeof detail.oldString === 'string' ? detail.oldString : ''
    const newText = typeof detail.newString === 'string' ? detail.newString : ''
    result = flatFallbackDiff(oldText, newText)
  } else {
    result = { entries: [], counts: [0, 0] }
  }
  detailDiffCache.set(detail, result)
  return result
}

export function diffEntriesOf(detail: Json): DiffLine[] {
  return cachedDiffFor(detail).entries
}

const nonNegNumber = (d: Json, key: string): number | undefined => {
  const v = d[key]
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
}

export function editCountsOf(detail: Json, detailType: string): [number, number] {
  if (detailType !== 'edit' && detailType !== 'write') return [0, 0]

  const added = nonNegNumber(detail, 'addedLines')
  const removed = nonNegNumber(detail, 'removedLines')
  if (added !== undefined && removed !== undefined) return [added, removed]

  if (typeof detail.unifiedDiff === 'string') {
    return cachedDiffFor(detail).counts
  }
  if (detailType === 'write') {
    const hit = writeCountCache.get(detail)
    if (hit) return hit
    const counts: [number, number] = [lineCount(typeof detail.content === 'string' ? detail.content : undefined), 0]
    writeCountCache.set(detail, counts)
    return counts
  }
  if (typeof detail.oldString === 'string' || typeof detail.newString === 'string') {
    return cachedDiffFor(detail).counts
  }
  return [0, 0]
}
