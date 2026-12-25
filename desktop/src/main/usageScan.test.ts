import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { aggregate, type Entry, monthCost } from '../shared/usage'
import {
  aggregateStates,
  compactState,
  createFileState,
  createSeenKeys,
  dropSeenForStates,
  ingestEntry,
  localUsage,
  measureSpaces,
  monthCostStates,
  pruneSeenKeys,
  readLines,
  resetUsageCaches,
  setSpaceCap,
  spaceSpend,
} from './usageScan'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function file(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'usage-scan-'))
  dirs.push(dir)
  const path = join(dir, 'log.jsonl')
  writeFileSync(path, text)
  return path
}

async function lines(path: string, from: number, to: number, chunk: number, longest = 1 << 20) {
  const seen: string[] = []
  const consumed = await readLines(path, from, to, (l) => seen.push(l), chunk, longest)
  return { seen, consumed }
}

describe('readLines', () => {
  it('reads a log a chunk at a time, lines split across chunks whole', async () => {
    const text = 'alpha\nbeta-beta\n\ngamma\n'
    const path = file(text)
    for (const chunk of [1, 2, 3, 5, 64]) {
      expect(await lines(path, 0, text.length, chunk)).toEqual({
        seen: ['alpha', 'beta-beta', 'gamma'],
        consumed: text.length,
      })
    }
  })

  it('stops after the last whole line, to go on from there', async () => {
    const text = 'one\ntwo\nthr'
    const path = file(text)
    const first = await lines(path, 0, text.length, 3)
    expect(first).toEqual({ seen: ['one', 'two'], consumed: 8 })
    writeFileSync(path, text + 'ee\n')
    expect(await lines(path, first.consumed, text.length + 3, 3)).toEqual({ seen: ['three'], consumed: 14 })
  })

  it('skips a line too long to keep and reads on after it', async () => {
    const long = 'x'.repeat(100)
    const text = `a\n${long}\nb\n`
    const path = file(text)
    for (const chunk of [4, 7, 200]) {
      expect(await lines(path, 0, text.length, chunk, 10)).toEqual({ seen: ['a', 'b'], consumed: text.length })
    }
  })

  it('keeps multibyte characters split across chunks', async () => {
    const text = '用量\n本机会话\n'
    const path = file(text)
    const size = Buffer.byteLength(text)
    expect(await lines(path, 0, size, 2)).toEqual({ seen: ['用量', '本机会话'], consumed: size })
  })

  it('handles multi-chunk long lines and concurrent reads safely', async () => {
    const a = 'a'.repeat(50_000)
    const b = 'b'.repeat(40_000)
    const pathA = file(`${a}\nendA\n`)
    const pathB = file(`${b}\nendB\n`)
    const [resA, resB] = await Promise.all([lines(pathA, 0, a.length + 6, 4096), lines(pathB, 0, b.length + 6, 4096)])
    expect(resA.seen).toEqual([a, 'endA'])
    expect(resB.seen).toEqual([b, 'endB'])
  })
})

describe('compacted usage buckets', () => {
  it('matches raw aggregate and monthCost while dropping raw entries for old turns', () => {
    const DAY = 86_400
    const now = 1_794_830_400
    const oldest = now - 31 * DAY
    const utc = () => 0
    const mk = (at: number, model: string, output: number, key: string | null): Entry => ({
      at,
      source: 'claude',
      model,
      tokens: { input: 1000, output, cacheRead: 2000, cacheWrite: 100 },
      key,
    })

    const raw: Entry[] = [
      mk(now - 10 * DAY, 'claude-opus-5-5', 10, 'old-k1'),
      mk(now - 10 * DAY + 2, 'claude-opus-5-5', 80, 'old-k1'),
      mk(now - 10 * DAY + 30, 'claude-sonnet-4-6', 40, 'old-k2'),
      mk(now - 2 * DAY, 'claude-opus-5-5', 120, null),
      mk(now - 2 * DAY + 10, 'mystery-model', 55, null),
      mk(now - 120, 'claude-opus-5-5', 20, 'live-k1'),
      mk(now - 60, 'claude-opus-5-5', 95, 'live-k1'),
      mk(now - 40 * DAY, 'claude-opus-5-5', 999, 'expired-k'),
    ]

    const coldFile = createFileState()
    coldFile.modified = (now - 3600) * 1000
    for (const e of raw.slice(0, 5)) ingestEntry(coldFile, e, oldest, now, utc)
    compactState(coldFile, now, oldest, utc)

    const liveFile = createFileState()
    liveFile.modified = now * 1000
    for (const e of raw.slice(5)) ingestEntry(liveFile, e, oldest, now, utc)
    compactState(liveFile, now, oldest, utc)

    expect(coldFile.pending.size).toBe(0)
    expect(coldFile.buckets.size).toBe(4)
    expect(liveFile.pending.size).toBe(1)

    const expected = aggregate(raw, now, utc)
    expected.files = 2
    const actual = aggregateStates([coldFile, liveFile], now, utc)
    expect(actual).toEqual(expected)
    expect(monthCostStates([coldFile, liveFile], now, utc)).toBeCloseTo(monthCost(raw, now, utc), 10)
  })

  it('dedupes cross-file duplicates and applies only output deltas across compacted and pending files', () => {
    const DAY = 86_400
    const now = 1_794_830_400
    const oldest = now - 31 * DAY
    const utc = () => 0
    const mk = (at: number, output: number, key: string): Entry => ({
      at,
      source: 'claude',
      model: 'claude-opus-5-5',
      tokens: { input: 1000, output, cacheRead: 2000, cacheWrite: 100 },
      key,
    })

    const e1 = mk(now - 3 * DAY, 80, 'shared-1')
    const e1Dup = mk(now - 3 * DAY, 80, 'shared-1')
    const e1More = mk(now - 3 * DAY + 5, 120, 'shared-1')
    const e2Base = mk(now - 2 * DAY, 50, 'shared-2')
    const e2PendingHigher = mk(now - 2 * DAY + 30, 90, 'shared-2')
    const e3Base = mk(now - 2 * DAY, 70, 'shared-3')
    const e3PendingLower = mk(now - 2 * DAY + 10, 40, 'shared-3')
    const raw = [e1, e1Dup, e1More, e2Base, e2PendingHigher, e3Base, e3PendingLower]

    const seen = createSeenKeys()
    const fileA = createFileState()
    fileA.modified = (now - 3600) * 1000
    ingestEntry(fileA, e1, oldest, now, utc, seen)
    ingestEntry(fileA, e2Base, oldest, now, utc, seen)
    ingestEntry(fileA, e3Base, oldest, now, utc, seen)
    compactState(fileA, now, oldest, utc, seen)

    const fileB = createFileState()
    fileB.modified = (now - 3600) * 1000
    ingestEntry(fileB, e1Dup, oldest, now, utc, seen)
    ingestEntry(fileB, e1More, oldest, now, utc, seen)
    compactState(fileB, now, oldest, utc, seen)

    const fileC = createFileState()
    fileC.modified = now * 1000
    fileC.pending.set(e2PendingHigher.key!, e2PendingHigher)
    fileC.pending.set(e3PendingLower.key!, e3PendingLower)

    const expected = aggregate(raw, now, utc)
    expected.files = 3
    const beforeCompact = aggregateStates([fileA, fileB, fileC], now, utc, seen)
    expect(beforeCompact.month.totals.tokens).toEqual(expected.month.totals.tokens)
    expect(beforeCompact.month.totals.responses).toBe(3)
    expect(beforeCompact.month.totals.cost).toBeCloseTo(expected.month.totals.cost, 10)
    expect(beforeCompact.week.totals.tokens).toEqual(expected.week.totals.tokens)
    expect(beforeCompact.week.totals.responses).toBe(3)
    expect(beforeCompact.week.totals.cost).toBeCloseTo(expected.week.totals.cost, 10)
    expect(monthCostStates([fileA, fileB, fileC], now, utc, seen)).toBeCloseTo(monthCost(raw, now, utc), 10)

    fileC.modified = (now - 3600) * 1000
    compactState(fileC, now, oldest, utc, seen)
    expect(fileC.pending.size).toBe(0)
    const afterCompact = aggregateStates([fileA, fileB, fileC], now, utc, seen)
    expect(afterCompact.month.totals.tokens).toEqual(expected.month.totals.tokens)
    expect(afterCompact.month.totals.responses).toBe(3)
    expect(afterCompact.month.totals.cost).toBeCloseTo(expected.month.totals.cost, 10)
    expect(monthCostStates([fileA, fileB, fileC], now, utc, seen)).toBeCloseTo(monthCost(raw, now, utc), 10)
  })

  it('applies only output deltas for >10m streaming turns after compaction and prunes old seen keys', () => {
    const DAY = 86_400
    const start = 1_794_830_000
    const oldest = start - 31 * DAY
    const utc = () => 0
    const mk = (at: number, output: number, key: string): Entry => ({
      at,
      source: 'claude',
      model: 'claude-opus-5-5',
      tokens: { input: 500, output, cacheRead: 1500, cacheWrite: 50 },
      key,
    })

    const chunk1 = mk(start, 20, 'long-turn')
    const chunk2 = mk(start + 720, 95, 'long-turn')
    const chunk3 = mk(start + 780, 140, 'long-turn')
    const staleDup = mk(start + 790, 60, 'long-turn')
    const raw = [chunk1, chunk2, chunk3, staleDup]

    const seen = createSeenKeys()
    const state = createFileState()
    state.modified = start * 1000
    ingestEntry(state, chunk1, oldest, start, utc, seen)

    const afterCold = start + 700
    compactState(state, afterCold, oldest, utc, seen)
    expect(state.pending.size).toBe(0)

    state.modified = (start + 790) * 1000
    ingestEntry(state, chunk2, oldest, start + 790, utc, seen)
    ingestEntry(state, chunk3, oldest, start + 790, utc, seen)
    ingestEntry(state, staleDup, oldest, start + 790, utc, seen)
    compactState(state, start + 790, oldest, utc, seen)

    const expected = aggregate(raw, start + 790, utc)
    expected.files = 1
    expect(aggregateStates([state], start + 790, utc, seen)).toEqual(expected)
    expect(monthCostStates([state], start + 790, utc, seen)).toBeCloseTo(monthCost(raw, start + 790, utc), 10)

    pruneSeenKeys(seen, start + 30 * DAY, utc)
    expect(seen.has('long-turn')).toBe(true)
    pruneSeenKeys(seen, start + 31 * DAY, utc)
    expect(seen.has('long-turn')).toBe(false)
  })

  it('preserves shared history on still-cached fork files when parent file is evicted', () => {
    const DAY = 86_400
    const now = 1_794_830_400
    const oldest = now - 31 * DAY
    const utc = () => 0
    const mk = (at: number, output: number, key: string): Entry => ({
      at,
      source: 'claude',
      model: 'claude-opus-5-5',
      tokens: { input: 2000, output, cacheRead: 4000, cacheWrite: 200 },
      key,
    })

    const shared1 = mk(now - 5 * DAY, 80, 'fork-shared-1')
    const shared2 = mk(now - 4 * DAY, 110, 'fork-shared-2')
    const forkOwn = mk(now - 1 * DAY, 90, 'fork-own-3')

    const seen = createSeenKeys()
    const parent = createFileState()
    parent.modified = (now - 3600) * 1000
    ingestEntry(parent, shared1, oldest, now, utc, seen)
    ingestEntry(parent, shared2, oldest, now, utc, seen)
    compactState(parent, now, oldest, utc, seen)

    const fork = createFileState()
    fork.modified = (now - 1800) * 1000
    ingestEntry(fork, shared1, oldest, now, utc, seen)
    ingestEntry(fork, shared2, oldest, now, utc, seen)
    ingestEntry(fork, forkOwn, oldest, now, utc, seen)
    compactState(fork, now, oldest, utc, seen)

    const expectedAll = aggregate([shared1, shared2, forkOwn], now, utc)
    expectedAll.files = 2
    expect(aggregateStates([parent, fork], now, utc, seen)).toEqual(expectedAll)

    dropSeenForStates(seen, new Set([parent]))
    const expectedAfterDrop = aggregate([shared1, shared2, forkOwn], now, utc)
    expectedAfterDrop.files = 1
    expect(aggregateStates([fork], now, utc, seen)).toEqual(expectedAfterDrop)
    expect(monthCostStates([fork], now, utc, seen)).toBeCloseTo(monthCost([shared1, shared2, forkOwn], now, utc), 10)

    compactState(fork, now, oldest, utc, seen)
    expect(fork.suppressed.size).toBe(0)
    expect(aggregateStates([fork], now, utc, seen)).toEqual(expectedAfterDrop)
    expect(monthCostStates([fork], now, utc, seen)).toBeCloseTo(monthCost([shared1, shared2, forkOwn], now, utc), 10)
  })

  it('scopes deduplication to matched states so cross-space forks count their own spend accurately', () => {
    const DAY = 86_400
    const now = 1_794_830_400
    const oldest = now - 31 * DAY
    const utc = () => 0
    const mk = (at: number, output: number, key: string): Entry => ({
      at,
      source: 'claude',
      model: 'claude-opus-5-5',
      tokens: { input: 2000, output, cacheRead: 4000, cacheWrite: 200 },
      key,
    })

    const shared1 = mk(now - 3 * DAY, 80, 'cross-1')
    const shared2 = mk(now - 2 * DAY, 120, 'cross-2')
    const forkBOwn = mk(now - 1 * DAY, 60, 'cross-b-own')
    const forkCOwn = mk(now - 1 * DAY, 70, 'cross-c-own')

    const seen = createSeenKeys()
    const spaceAParent = createFileState()
    spaceAParent.modified = (now - 3600) * 1000
    ingestEntry(spaceAParent, shared1, oldest, now, utc, seen)
    ingestEntry(spaceAParent, shared2, oldest, now, utc, seen)
    compactState(spaceAParent, now, oldest, utc, seen)

    const spaceBFork1 = createFileState()
    spaceBFork1.modified = (now - 1800) * 1000
    ingestEntry(spaceBFork1, shared1, oldest, now, utc, seen)
    ingestEntry(spaceBFork1, shared2, oldest, now, utc, seen)
    ingestEntry(spaceBFork1, forkBOwn, oldest, now, utc, seen)
    compactState(spaceBFork1, now, oldest, utc, seen)

    const spaceBFork2 = createFileState()
    spaceBFork2.modified = (now - 1800) * 1000
    ingestEntry(spaceBFork2, shared1, oldest, now, utc, seen)
    ingestEntry(spaceBFork2, shared2, oldest, now, utc, seen)
    ingestEntry(spaceBFork2, forkCOwn, oldest, now, utc, seen)
    compactState(spaceBFork2, now, oldest, utc, seen)

    expect(monthCostStates([spaceBFork1], now, utc, seen)).toBeCloseTo(
      monthCost([shared1, shared2, forkBOwn], now, utc),
      10,
    )
    expect(monthCostStates([spaceBFork1, spaceBFork2], now, utc, seen)).toBeCloseTo(
      monthCost([shared1, shared2, forkBOwn, forkCOwn], now, utc),
      10,
    )
    expect(monthCostStates([spaceAParent, spaceBFork1, spaceBFork2], now, utc, seen)).toBeCloseTo(
      monthCost([shared1, shared2, forkBOwn, forkCOwn], now, utc),
      10,
    )
  })

  it('tracks cross-space fork spend and survives parent deletion end-to-end in localUsage and measureSpaces', async () => {
    const root = mkdtempSync(join(tmpdir(), 'usage-e2e-'))
    dirs.push(root)
    const claudeDir = join(root, 'claude')
    const codexDir = join(root, 'codex')
    const dataDir = join(root, 'data')
    const spaceA = join(root, 'space-a')
    const spaceB = join(root, 'space-b')
    const projDir = join(claudeDir, 'projects', 'proj')
    mkdirSync(projDir, { recursive: true })
    mkdirSync(join(spaceA, 'agents'), { recursive: true })
    mkdirSync(join(spaceB, 'agents'), { recursive: true })

    const prevClaude = process.env.CLAUDE_CONFIG_DIR
    const prevCodex = process.env.CODEX_HOME
    const prevData = process.env.ARIES_DATA_DIR
    const prevE2e = process.env.ARIES_E2E
    process.env.CLAUDE_CONFIG_DIR = claudeDir
    process.env.CODEX_HOME = codexDir
    process.env.ARIES_DATA_DIR = dataDir
    process.env.ARIES_E2E = '1'
    resetUsageCaches()
    try {
      const ts = new Date(Date.now() - 3600 * 1000).toISOString()
      const line = (id: string, input: number, output: number) =>
        JSON.stringify({
          type: 'assistant',
          timestamp: ts,
          requestId: `req-${id}`,
          message: {
            id: `msg-${id}`,
            model: 'claude-opus-5-5',
            usage: {
              input_tokens: input,
              output_tokens: output,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        })

      const parentId = '11111111-1111-4111-8111-111111111111'
      const forkId = '22222222-2222-4222-8222-222222222222'
      const parentPath = join(projDir, `${parentId}.jsonl`)
      const forkPath = join(projDir, `${forkId}.jsonl`)
      const sharedLine = line('shared', 500_000, 50_000)
      const forkLine = line('fork-only', 250_000, 25_000)
      writeFileSync(parentPath, `${sharedLine}\n`)
      writeFileSync(forkPath, `${sharedLine}\n${forkLine}\n`)
      writeFileSync(join(spaceA, 'agents', 'a.json'), JSON.stringify({ persistence: { sessionId: parentId } }))
      writeFileSync(join(spaceB, 'agents', 'b.json'), JSON.stringify({ persistence: { sessionId: forkId } }))

      await setSpaceCap(spaceA, 100)
      await setSpaceCap(spaceB, 100)
      await measureSpaces()
      const sharedCost = (500_000 * 4 + 50_000 * 20) / 1e6
      const forkCost = (250_000 * 4 + 25_000 * 20) / 1e6
      expect(spaceSpend(spaceA)?.spent).toBeCloseTo(sharedCost, 6)
      expect(spaceSpend(spaceB)?.spent).toBeCloseTo(sharedCost + forkCost, 6)

      const beforeDelete = (await localUsage()) as { month: { totals: { c: number; r: number } } }
      expect(beforeDelete.month.totals.c).toBeCloseTo(sharedCost + forkCost, 6)
      expect(beforeDelete.month.totals.r).toBe(2)

      unlinkSync(parentPath)
      const afterDelete = (await localUsage()) as { month: { totals: { c: number; r: number } } }
      expect(afterDelete.month.totals.c).toBeCloseTo(sharedCost + forkCost, 6)
      expect(afterDelete.month.totals.r).toBe(2)
    } finally {
      resetUsageCaches()
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevClaude
      if (prevCodex === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = prevCodex
      if (prevData === undefined) delete process.env.ARIES_DATA_DIR
      else process.env.ARIES_DATA_DIR = prevData
      if (prevE2e === undefined) delete process.env.ARIES_E2E
      else process.env.ARIES_E2E = prevE2e
    }
  })
})
