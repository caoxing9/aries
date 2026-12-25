type Json = Record<string, unknown>

export type DiffKind = 'add' | 'del' | 'hunk' | 'meta' | 'context'

export interface DiffLine {
  kind: DiffKind
  text: string
}

const CONTEXT = 3
const MYERS_MAX_D = 1500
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

type Op = { kind: 'eq'; a: number; b: number } | { kind: 'del'; a: number } | { kind: 'ins'; b: number }

function myersRange(
  a: string[],
  a0: number,
  a1: number,
  b: string[],
  b0: number,
  b1: number,
  budget: number,
  vf: Int32Array,
  vb: Int32Array,
  off: number,
  out: Op[],
): boolean {
  while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) {
    out.push({ kind: 'eq', a: a0, b: b0 })
    a0++
    b0++
  }
  let suf = 0
  while (a0 < a1 - suf && b0 < b1 - suf && a[a1 - 1 - suf] === b[b1 - 1 - suf]) suf++
  const aEnd = a1 - suf
  const bEnd = b1 - suf
  const n = aEnd - a0
  const m = bEnd - b0

  if (n === 0) {
    for (let j = b0; j < bEnd; j++) out.push({ kind: 'ins', b: j })
    for (let i = 0; i < suf; i++) out.push({ kind: 'eq', a: aEnd + i, b: bEnd + i })
    return true
  }
  if (m === 0) {
    for (let i = a0; i < aEnd; i++) out.push({ kind: 'del', a: i })
    for (let i = 0; i < suf; i++) out.push({ kind: 'eq', a: aEnd + i, b: bEnd + i })
    return true
  }

  const delta = n - m
  const odd = (delta & 1) !== 0
  const maxHalf = Math.min(Math.ceil((n + m) / 2), Math.floor((budget + 1) / 2))
  let found = false
  let leftA = 0
  let leftB = 0
  let rightA = 0
  let rightB = 0
  let snakeA = 0
  let snakeB = 0
  let snakeLen = 0
  let editKind: 'del' | 'ins' = 'del'
  let editPos = 0
  let editBeforeSnake = true
  let leftBudget = 0
  let rightBudget = 0

  outer: for (let d = 0; d <= maxHalf; d++) {
    for (let k = -d; k <= d; k += 2) {
      let prevX: number
      let sx: number
      if (d === 0) {
        prevX = 0
        sx = 0
      } else if (k === -d || (k !== d && vf[k - 1 + off] < vf[k + 1 + off])) {
        prevX = vf[k + 1 + off]
        sx = prevX
      } else {
        prevX = vf[k - 1 + off]
        sx = prevX + 1
      }
      const sy = sx - k
      let x = sx
      let y = sy
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x++
        y++
      }
      vf[k + off] = x
      if (odd && d > 0 && 2 * d - 1 <= budget) {
        const bk = delta - k
        if (bk >= -(d - 1) && bk <= d - 1 && x + vb[bk + off] >= n) {
          found = true
          leftA = a0 + prevX
          leftB = b0 + (sx === prevX ? sy - 1 : sy)
          editBeforeSnake = true
          if (sx === prevX + 1) {
            editKind = 'del'
            editPos = a0 + prevX
          } else {
            editKind = 'ins'
            editPos = b0 + sy - 1
          }
          snakeA = a0 + sx
          snakeB = b0 + sy
          snakeLen = x - sx
          rightA = a0 + x
          rightB = b0 + y
          leftBudget = d - 1
          rightBudget = d - 1
          break outer
        }
      }
    }

    if (2 * d > budget) break

    for (let bk = -d; bk <= d; bk += 2) {
      let prevBx: number
      let sbx: number
      if (d === 0) {
        prevBx = 0
        sbx = 0
      } else if (bk === -d || (bk !== d && vb[bk - 1 + off] < vb[bk + 1 + off])) {
        prevBx = vb[bk + 1 + off]
        sbx = prevBx
      } else {
        prevBx = vb[bk - 1 + off]
        sbx = prevBx + 1
      }
      const sby = sbx - bk
      let bx = sbx
      let by = sby
      while (bx < n && by < m && a[aEnd - 1 - bx] === b[bEnd - 1 - by]) {
        bx++
        by++
      }
      vb[bk + off] = bx
      if (!odd) {
        const fk = delta - bk
        if (fk >= -d && fk <= d && vf[fk + off] + bx >= n) {
          found = true
          leftA = aEnd - bx
          leftB = bEnd - by
          editBeforeSnake = false
          snakeA = aEnd - bx
          snakeB = bEnd - by
          snakeLen = bx - sbx
          if (sbx === prevBx + 1) {
            editKind = 'del'
            editPos = aEnd - sbx
          } else {
            editKind = 'ins'
            editPos = bEnd - sby
          }
          rightA = aEnd - prevBx
          rightB = bEnd - (sbx === prevBx ? sby - 1 : sby)
          leftBudget = d
          rightBudget = d - 1
          break outer
        }
      }
    }
  }

  if (!found) return false

  if (!myersRange(a, a0, leftA, b, b0, leftB, leftBudget, vf, vb, off, out)) return false
  if (editBeforeSnake) {
    out.push(editKind === 'del' ? { kind: 'del', a: editPos } : { kind: 'ins', b: editPos })
    for (let i = 0; i < snakeLen; i++) out.push({ kind: 'eq', a: snakeA + i, b: snakeB + i })
  } else {
    for (let i = 0; i < snakeLen; i++) out.push({ kind: 'eq', a: snakeA + i, b: snakeB + i })
    out.push(editKind === 'del' ? { kind: 'del', a: editPos } : { kind: 'ins', b: editPos })
  }
  if (!myersRange(a, rightA, aEnd, b, rightB, bEnd, rightBudget, vf, vb, off, out)) return false
  for (let i = 0; i < suf; i++) out.push({ kind: 'eq', a: aEnd + i, b: bEnd + i })
  return true
}

function myers(a: string[], b: string[]): Op[] {
  const n = a.length
  const m = b.length
  if (n === 0) return b.map((_, idx) => ({ kind: 'ins', b: idx }))
  if (m === 0) return a.map((_, idx) => ({ kind: 'del', a: idx }))

  const budget = Math.min(n + m, MYERS_MAX_D)
  const off = Math.floor((budget + 1) / 2) + 1
  const vf = new Int32Array(2 * off + 1)
  const vb = new Int32Array(2 * off + 1)
  const ops: Op[] = []
  if (myersRange(a, 0, n, b, 0, m, budget, vf, vb, off, ops)) return ops

  const fallback: Op[] = []
  for (let i = 0; i < n; i++) fallback.push({ kind: 'del', a: i })
  for (let j = 0; j < m; j++) fallback.push({ kind: 'ins', b: j })
  return fallback
}

function computeDiffEntries(
  oldText: string,
  newText: string,
  context = CONTEXT,
): { entries: DiffLine[]; added: number; removed: number } {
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
  if (aMid.length === 0 && bMid.length === 0) return { entries: [], added: 0, removed: 0 }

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

  const out: DiffLine[] = []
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
    out.push({ kind: 'hunk', text: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@` })
    for (let i = hunkStart; i < hunkEnd; i++) {
      const op = ops[i]
      if (op.kind === 'eq') out.push({ kind: 'context', text: ` ${a[op.a]}` })
      else if (op.kind === 'del') out.push({ kind: 'del', text: `-${a[op.a]}` })
      else out.push({ kind: 'add', text: `+${b[op.b]}` })
    }
    idx = hunkEnd
  }

  return { entries: out, added, removed }
}

export function unifiedDiffLines(
  oldText: string,
  newText: string,
  context = CONTEXT,
): { lines: string[]; added: number; removed: number } {
  const { entries, added, removed } = computeDiffEntries(oldText, newText, context)
  return { lines: entries.map((e) => e.text), added, removed }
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
    const { entries, added, removed } = computeDiffEntries(oldText, newText)
    result = { entries, counts: [added, removed] }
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
