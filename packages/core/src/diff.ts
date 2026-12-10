// Pure-TypeScript line-level diffing, hunk-aware unified-diff parsing, and
// canonical edit/write line counts shared by Desktop and Mobile.
//
// New service events already carry pre-clip `addedLines`/`removedLines` and a
// real `unifiedDiff`, while this module also ensures already-persisted
// timelines (e.g. historical ACP edits storing full-file `oldString`/`newString`)
// and third-party/older services display accurate counts and contextual diffs.

type Json = Record<string, unknown>

export type DiffKind = 'add' | 'del' | 'hunk' | 'meta' | 'context'

export interface DiffLine {
  kind: DiffKind
  text: string
}

const CONTEXT = 3
const MYERS_MAX_D = 1500
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

const entriesCache = new WeakMap<Json, DiffLine[]>()
const countsCache = new WeakMap<Json, { detailType: string; counts: [number, number] }>()

/** Splits text into logical lines: `""` -> [], `"a\n"` -> ["a"], CRLF normalized. */
export function splitLines(text: string): string[] {
  if (!text) return []
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text
  return trimmed.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

/** Exact line count (POSIX-aware: a trailing newline does not add an extra line). */
export function lineCount(text: string | undefined): number {
  return text ? splitLines(text).length : 0
}

type Op = { kind: 'eq'; a: number; b: number } | { kind: 'del'; a: number } | { kind: 'ins'; b: number }

/** Myers O(ND) shortest edit script with packed Int32Array trace and distance cap. */
function myers(a: string[], b: string[]): Op[] {
  const n = a.length
  const m = b.length
  if (n === 0) return b.map((_, idx) => ({ kind: 'ins', b: idx }))
  if (m === 0) return a.map((_, idx) => ({ kind: 'del', a: idx }))

  const maxD = Math.min(n + m, MYERS_MAX_D)
  const off = maxD
  const v = new Int32Array(2 * maxD + 1)
  const trace: Int32Array[] = []
  let foundD = -1

  outer: for (let d = 0; d <= maxD; d++) {
    const snap = new Int32Array(d + 1)
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (d === 0) {
        x = 0
      } else if (k === -d || (k !== d && v[k - 1 + off] < v[k + 1 + off])) {
        x = v[k + 1 + off]
      } else {
        x = v[k - 1 + off] + 1
      }
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[k + off] = x
      snap[(k + d) >> 1] = x
      if (x === n && y === m) {
        trace.push(snap)
        foundD = d
        break outer
      }
    }
    trace.push(snap)
  }

  if (foundD < 0) {
    const fallback: Op[] = []
    for (let i = 0; i < n; i++) fallback.push({ kind: 'del', a: i })
    for (let j = 0; j < m; j++) fallback.push({ kind: 'ins', b: j })
    return fallback
  }

  const ops: Op[] = []
  let x = n
  let y = m
  for (let d = foundD; d >= 1; d--) {
    const k = x - y
    const prev = trace[d - 1]
    const prevV = (kk: number) => prev[(kk + (d - 1)) >> 1]
    const prevK = k === -d || (k !== d && prevV(k - 1) < prevV(k + 1)) ? k + 1 : k - 1
    const prevX = prevV(prevK)
    const midX = prevK === k + 1 ? prevX : prevX + 1
    const midY = midX - k
    while (x > midX && y > midY) {
      x--
      y--
      ops.push({ kind: 'eq', a: x, b: y })
    }
    if (prevK === k + 1) {
      y--
      ops.push({ kind: 'ins', b: y })
    } else {
      x--
      ops.push({ kind: 'del', a: x })
    }
  }
  while (x > 0 && y > 0) {
    x--
    y--
    ops.push({ kind: 'eq', a: x, b: y })
  }
  ops.reverse()
  return ops
}

/** Computes standard unified diff lines (3 lines of context) and exact added/removed counts. */
export function unifiedDiffLines(
  oldText: string,
  newText: string,
  context = CONTEXT,
): { lines: string[]; added: number; removed: number } {
  const a = splitLines(oldText)
  const b = splitLines(newText)

  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (
    suffix + prefix < a.length &&
    suffix + prefix < b.length &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++
  }

  const aMid = a.slice(prefix, a.length - suffix)
  const bMid = b.slice(prefix, b.length - suffix)
  if (aMid.length === 0 && bMid.length === 0) return { lines: [], added: 0, removed: 0 }

  const midOps = myers(aMid, bMid)
  const leadKeep = Math.min(prefix, context)
  const tailKeep = Math.min(suffix, context)
  const baseA = prefix - leadKeep
  const baseB = prefix - leadKeep

  const ops: Op[] = []
  for (let i = 0; i < leadKeep; i++) ops.push({ kind: 'eq', a: baseA + i, b: baseB + i })
  let added = 0
  let removed = 0
  for (const op of midOps) {
    if (op.kind === 'eq') ops.push({ kind: 'eq', a: prefix + op.a, b: prefix + op.b })
    else if (op.kind === 'del') {
      removed++
      ops.push({ kind: 'del', a: prefix + op.a })
    } else {
      added++
      ops.push({ kind: 'ins', b: prefix + op.b })
    }
  }
  const sufA = a.length - suffix
  const sufB = b.length - suffix
  for (let i = 0; i < tailKeep; i++) ops.push({ kind: 'eq', a: sufA + i, b: sufB + i })

  const out: string[] = []
  let idx = 0
  let anchorIdx = 0
  let oldAnchor = baseA
  let newAnchor = baseB
  while (idx < ops.length) {
    if (ops[idx].kind === 'eq') {
      idx++
      continue
    }
    const hunkStart = Math.max(0, idx - context)
    let hunkEnd = idx + 1
    let cursor = hunkEnd
    while (cursor < ops.length) {
      if (ops[cursor].kind !== 'eq') {
        hunkEnd = cursor + 1
        cursor++
      } else {
        let eqRun = 0
        while (cursor + eqRun < ops.length && ops[cursor + eqRun].kind === 'eq') eqRun++
        if (cursor + eqRun < ops.length && eqRun <= context * 2) {
          cursor += eqRun
        } else {
          hunkEnd = Math.min(cursor + context, ops.length)
          break
        }
      }
    }
    if (cursor >= ops.length) hunkEnd = Math.min(hunkEnd + context, ops.length)

    let oldCount = 0
    let newCount = 0
    for (let i = hunkStart; i < hunkEnd; i++) {
      const op = ops[i]
      if (op.kind === 'eq') {
        oldCount++
        newCount++
      } else if (op.kind === 'del') oldCount++
      else newCount++
    }
    while (anchorIdx < hunkStart) {
      const op = ops[anchorIdx++]
      if (op.kind === 'eq') {
        oldAnchor++
        newAnchor++
      } else if (op.kind === 'del') oldAnchor++
      else newAnchor++
    }
    const oldStart = oldCount === 0 ? oldAnchor : oldAnchor + 1
    const newStart = newCount === 0 ? newAnchor : newAnchor + 1
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (let i = hunkStart; i < hunkEnd; i++) {
      const op = ops[i]
      if (op.kind === 'eq') out.push(` ${a[op.a]}`)
      else if (op.kind === 'del') out.push(`-${a[op.a]}`)
      else out.push(`+${b[op.b]}`)
    }
    idx = hunkEnd
  }

  return { lines: out, added, removed }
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

/**
 * Classifies every line of a unified diff with hunk-aware state tracking so
 * added/removed lines like `+++i;` or `----` inside `@@ -a,b +c,d @@` hunks
 * are distinguished from file headers (`--- a/...`, `+++ b/...`) outside hunks.
 */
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

/** Counts actual added and removed lines in a unified diff string. */
export function countUnifiedDiff(diff: string): [number, number] {
  let added = 0
  let removed = 0
  for (const entry of classifyUnifiedDiff(splitLines(diff))) {
    if (entry.kind === 'add') added++
    else if (entry.kind === 'del') removed++
  }
  return [added, removed]
}

/** Classified unified-diff lines to render for an `edit` (or overwrite `write`) detail. */
export function diffEntriesOf(detail: Json): DiffLine[] {
  const cached = entriesCache.get(detail)
  if (cached) return cached

  let result: DiffLine[] = []
  if (typeof detail.unifiedDiff === 'string') {
    result = detail.unifiedDiff ? classifyUnifiedDiff(splitLines(detail.unifiedDiff)) : []
  } else if (typeof detail.oldString === 'string' || typeof detail.newString === 'string') {
    const oldText = typeof detail.oldString === 'string' ? detail.oldString : ''
    const newText = typeof detail.newString === 'string' ? detail.newString : ''
    result = classifyUnifiedDiff(unifiedDiffLines(oldText, newText).lines)
  }

  entriesCache.set(detail, result)
  return result
}

const nonNegNumber = (d: Json, key: string): number | undefined => {
  const v = d[key]
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
}

/**
 * Exact `[added, removed]` lines for an `edit` or `write` tool detail:
 * 1. Authoritative pre-clip `addedLines`/`removedLines` from the service when present.
 * 2. Hunk-aware count over `unifiedDiff`.
 * 3. Line count of `content` for `write`.
 * 4. Real line-level diff of `oldString` vs `newString` (cached by detail object).
 */
export function editCountsOf(detail: Json, detailType: string): [number, number] {
  if (detailType !== 'edit' && detailType !== 'write') return [0, 0]

  const added = nonNegNumber(detail, 'addedLines')
  const removed = nonNegNumber(detail, 'removedLines')
  if (added !== undefined && removed !== undefined) return [added, removed]

  const cached = countsCache.get(detail)
  if (cached && cached.detailType === detailType) return cached.counts

  let result: [number, number]
  if (typeof detail.unifiedDiff === 'string') {
    result = detail.unifiedDiff ? countUnifiedDiff(detail.unifiedDiff) : [0, 0]
  } else if (detailType === 'write') {
    result = [lineCount(typeof detail.content === 'string' ? detail.content : undefined), 0]
  } else if (typeof detail.oldString === 'string' || typeof detail.newString === 'string') {
    const oldText = typeof detail.oldString === 'string' ? detail.oldString : ''
    const newText = typeof detail.newString === 'string' ? detail.newString : ''
    const { added: a, removed: r } = unifiedDiffLines(oldText, newText)
    result = [a, r]
  } else {
    result = [0, 0]
  }

  countsCache.set(detail, { detailType, counts: result })
  return result
}
