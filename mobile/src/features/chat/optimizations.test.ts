import { beforeEach, describe, expect, it, vi } from 'vitest'
import { foldAs, type Row } from '@aries/core/fold'
import type { Agent } from '@aries/core/model'
import type { Item } from '@aries/core/timeline'
import { batchDiffLines } from './diffBlocks'
import { stabilizeTimelineRows, toolSubagentIds } from './timelineRows'
import { markdownChunks } from '@/features/files/markdownChunks'
import { cachedStableAttentionSummary, clearOrchestrationSelectorCaches } from '@aries/core/orchestrationSelectors'

const storedChipFiles = new Map<string, string>()
let deferredChipWrites: { uri: string; resolve: () => void; reject: (err: Error) => void }[] | null = null
let chipWriteCalls = 0

class MockChipDir {
  readonly uri: string
  exists = true
  constructor(...parts: (string | MockChipDir)[]) {
    this.uri = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/')
  }
  create() {
    this.exists = true
  }
  list() {
    const prefix = `${this.uri}/`
    const out: MockChipFile[] = []
    for (const uri of storedChipFiles.keys()) {
      if (!uri.startsWith(prefix)) continue
      const rest = uri.slice(prefix.length)
      if (!rest.includes('/')) out.push(new MockChipFile(this, rest))
    }
    return out
  }
  delete() {
    const prefix = `${this.uri}/`
    for (const k of [...storedChipFiles.keys()]) {
      if (k === this.uri || k.startsWith(prefix)) storedChipFiles.delete(k)
    }
  }
}

class MockChipFile {
  readonly uri: string
  readonly name: string
  constructor(...parts: (string | MockChipDir)[]) {
    this.uri = parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/')
    this.name = this.uri.slice(this.uri.lastIndexOf('/') + 1)
  }
  get exists() {
    return storedChipFiles.has(this.uri)
  }
  async write(data: string) {
    chipWriteCalls += 1
    if (deferredChipWrites) {
      await new Promise<void>((resolve, reject) => {
        deferredChipWrites!.push({
          uri: this.uri,
          resolve: () => {
            storedChipFiles.set(this.uri, data)
            resolve()
          },
          reject,
        })
      })
      return
    }
    storedChipFiles.set(this.uri, data)
  }
  delete() {
    storedChipFiles.delete(this.uri)
  }
}

let manipulateImpl: (uri: string) => unknown = () => ({})

vi.mock('expo-file-system', () => ({
  Directory: MockChipDir,
  File: MockChipFile,
  Paths: { cache: new MockChipDir('file:///cache'), document: new MockChipDir('file:///doc') },
}))
vi.mock('expo-image-manipulator', () => ({
  ImageManipulator: { manipulate: (uri: string) => manipulateImpl(uri) },
  SaveFormat: { JPEG: 'jpeg', PNG: 'png' },
}))
vi.mock('@/lib/i18n', () => ({ t: (s: string) => s, tf: (s: string) => s }))
vi.mock('@/lib/notice', () => ({ notify: () => {} }))
vi.mock('@/lib/pictures', () => ({ keepPictures: () => {} }))

const { IMAGE_COMPRESS, isPngSource, jpegFileName, MAX_IMAGE_EDGE, pngFileName, prepareImageAttachment, resizeTarget } =
  await import('./imageResize')
const { mergeSubTimelineItems } = await import('./store')
const { cachedActiveTodos, clearActiveTodosCache } = await import('./todoCache')
const { MAX_CHIP_THUMBS, clearChipThumbs, getCachedChipThumb, writeChipThumb } = await import('@/lib/chipThumbs')

beforeEach(() => {
  storedChipFiles.clear()
  deferredChipWrites = null
  chipWriteCalls = 0
  manipulateImpl = () => ({})
  clearChipThumbs()
  clearActiveTodosCache()
  clearOrchestrationSelectorCaches()
})

describe('stabilizeTimelineRows', () => {
  it('reuses identical entry refs for unchanged rows while updating only the streaming tail', () => {
    const userItem: Item = { kind: 'user', text: 'hello', at: '2026-01-01T00:00:00Z' }
    const reply1: Item = { kind: 'assistant', text: 'Hel', at: '2026-01-01T00:00:01Z' }
    const items1: Item[] = [userItem, reply1]
    const rows1 = foldAs(items1, true, {}, 'quiet', { dockedTodos: true }).reverse()
    const first = stabilizeTimelineRows(new Map(), [], rows1, items1, true)

    const reply2: Item = { kind: 'assistant', text: 'Hello world', at: '2026-01-01T00:00:02Z' }
    const items2: Item[] = [userItem, reply2]
    const rows2 = foldAs(items2, true, {}, 'quiet', { dockedTodos: true }).reverse()
    const second = stabilizeTimelineRows(first.byKey, items1, rows2, items2, true)

    expect(second.entries[0]).not.toBe(first.entries[0])
    expect(second.entries[0].streaming).toBe(true)
    expect(second.entries[1]).toBe(first.entries[1])

    const rows3 = foldAs(items2, false, {}, 'quiet', { dockedTodos: true }).reverse()
    const settled = stabilizeTimelineRows(second.byKey, items2, rows3, items2, false)
    expect(settled.entries[0]).not.toBe(second.entries[0])
    expect(settled.entries[0].streaming).toBe(false)
    expect(settled.entries[1]).toBe(second.entries[1])
  })

  it('invalidates live and live turn-meta rows even when items and rows array refs are unchanged', () => {
    const userItem: Item = { kind: 'user', text: 'run task', at: '2026-01-01T00:00:00Z' }
    const reply: Item = { kind: 'assistant', text: 'Working', at: '2026-01-01T00:00:01Z' }
    const items: Item[] = [userItem, reply]
    const folded = foldAs(items, true, {}, 'quiet', { dockedTodos: true, turnDuration: 'top-left' })
    folded.push({ kind: 'live' })
    const rows = folded.reverse()

    const first = stabilizeTimelineRows(new Map(), [], rows, items, true, '0::::2026-01-01T00:00:00Z')
    const second = stabilizeTimelineRows(
      first.byKey,
      items,
      rows,
      items,
      true,
      '1:perm-1:approval:Run bash:2026-01-01T00:00:05Z',
    )

    const liveIdx = rows.findIndex((r) => r.kind === 'live')
    const liveMetaIdx = rows.findIndex((r) => r.kind === 'turn-meta' && r.meta.live)
    const userIdx = rows.findIndex((r) => r.kind === 'item' && items[r.index]?.kind === 'user')

    expect(liveIdx).toBeGreaterThanOrEqual(0)
    expect(liveMetaIdx).toBeGreaterThanOrEqual(0)
    expect(userIdx).toBeGreaterThanOrEqual(0)
    expect(second.entries[liveIdx]).not.toBe(first.entries[liveIdx])
    expect(second.entries[liveIdx].liveRevision).toBe('1:perm-1:approval:Run bash:2026-01-01T00:00:05Z')
    expect(second.entries[liveMetaIdx]).not.toBe(first.entries[liveMetaIdx])
    expect(second.entries[userIdx]).toBe(first.entries[userIdx])
  })

  it('stabilizes and invalidates unified subagents rows when entries, turnKey, or open state change', () => {
    const userItem: Item = { kind: 'user', messageId: 'm1', text: 'delegate work', at: '2026-01-01T00:00:00Z' }
    const nativeTool: Item = {
      kind: 'tool',
      callId: 'call-native-1',
      name: 'Agent',
      summary: 'Explore codebase',
      status: 'completed',
      detailType: 'sub_agent',
      detail: { type: 'sub_agent', subAgentType: 'Explore', description: 'Explore codebase' },
      at: '2026-01-01T00:00:01Z',
    }
    const orchTool: Item = {
      kind: 'tool',
      callId: 'call-orch-1',
      name: 'aries_orch',
      summary: 'delegate',
      status: 'completed',
      detailType: 'unknown',
      detail: {
        type: 'unknown',
        orch: {
          actions: ['delegate'],
          primaryAction: 'delegate',
          docked: true,
          isEvidence: true,
          isSettle: false,
          isError: false,
          peer: false,
          workerId: 'w-1',
          provider: 'codex',
          label: 'Reviewer',
        },
      },
      at: '2026-01-01T00:00:02Z',
    }
    const deliveryItem: Item = {
      kind: 'user',
      source: 'orchestration',
      text: 'Delivered',
      orchestration: {
        workers: [{ workerId: 'w-1', label: 'Reviewer', provider: 'codex', status: 'completed' }],
      },
      at: '2026-01-01T00:00:03Z',
    }
    const replyItem: Item = { kind: 'assistant', text: 'All done', at: '2026-01-01T00:00:04Z' }
    const baseItems: Item[] = [userItem, nativeTool, orchTool, deliveryItem, replyItem]
    const entry = {
      key: 'w:w-1',
      kind: 'worker' as const,
      childId: 'w-1',
      seq: 1,
      status: 'completed' as const,
      origin: 'review' as const,
      title: 'Reviewer',
      provider: 'codex',
      clickable: true,
      firstSeenOrder: 0,
    }
    const turnSubagents = {
      parentAgentId: 'p1',
      epoch: 'ep1',
      revision: 1,
      live: {
        phase: 'settled' as const,
        crownMode: 'settled' as const,
        suppressLastTurnSettled: false,
        waitingOnWorkers: false,
        waveKey: 'p1:u:m1:idle',
        active: [],
        completedKeys: ['w:w-1'],
        runningCount: 0,
        waitingCount: 0,
        doneInActiveCount: 0,
        totalActiveCount: 0,
        completedCount: 1,
      },
      turns: {
        'u:m1': { turnKey: 'u:m1', startSeq: 1, endSeq: 5, hasRunningTool: false, entries: [entry] },
      },
    }

    const folded = foldAs(baseItems, false, {}, 'quiet', {
      dockedTodos: true,
      dockedSubagents: true,
      turnSubagents,
      liveSubagents: turnSubagents.live.suppressLastTurnSettled,
    })
    expect(folded.map((r) => r.kind)).not.toContain('orch')
    const foldedSub = folded.find((r): r is Extract<Row, { kind: 'subagents' }> => r.kind === 'subagents')
    expect(foldedSub).toBeDefined()
    expect(foldedSub?.entries).toEqual([entry])

    const subRow: Extract<Row, { kind: 'subagents' }> = foldedSub!
    const first = stabilizeTimelineRows(new Map(), [], [subRow], baseItems, false)

    const tailUser: Item = { kind: 'user', text: 'follow up', at: '2026-01-01T00:01:00Z' }
    const sameSliceItems: Item[] = [...baseItems, tailUser]
    const clonedSubRow: Extract<Row, { kind: 'subagents' }> = {
      ...subRow,
      entries: [{ ...entry }],
    }
    const unchanged = stabilizeTimelineRows(first.byKey, baseItems, [clonedSubRow], sameSliceItems, false)
    expect(unchanged.entries[0]).toBe(first.entries[0])

    const toggledOpen = stabilizeTimelineRows(
      unchanged.byKey,
      sameSliceItems,
      [{ ...clonedSubRow, open: !clonedSubRow.open }],
      sameSliceItems,
      false,
    )
    expect(toggledOpen.entries[0]).not.toBe(unchanged.entries[0])

    const changedTurnKey = stabilizeTimelineRows(
      unchanged.byKey,
      sameSliceItems,
      [{ ...clonedSubRow, turnKey: 'u:m2' }],
      sameSliceItems,
      false,
    )
    expect(changedTurnKey.entries[0]).not.toBe(unchanged.entries[0])

    const changedEntries = stabilizeTimelineRows(
      unchanged.byKey,
      sameSliceItems,
      [{ ...clonedSubRow, entries: [{ ...entry, clickable: false }] }],
      sameSliceItems,
      false,
    )
    expect(changedEntries.entries[0]).not.toBe(unchanged.entries[0])
  })

  it('suppresses last-turn settled subagents row during live wave and resolves leadingTurnKey for paginated heads', () => {
    const turn1User: Item = { kind: 'user', messageId: 'm1', text: 'first', at: '2026-01-01T00:00:00Z' }
    const turn1Reply: Item = { kind: 'assistant', text: 'done 1', at: '2026-01-01T00:00:05Z' }
    const turn2User: Item = { kind: 'user', messageId: 'm2', text: 'second', at: '2026-01-01T00:01:00Z' }
    const turn2Tool: Item = {
      kind: 'tool',
      callId: 'c2',
      name: 'Agent',
      summary: 'Search',
      status: 'running',
      detailType: 'sub_agent',
      detail: { type: 'sub_agent', subagentIds: ['sub-2'] },
      at: '2026-01-01T00:01:01Z',
    }
    const entry1 = {
      key: 'n:sub-1',
      kind: 'native' as const,
      childId: 'sub-1',
      seq: 1,
      status: 'completed' as const,
      origin: 'native' as const,
      title: 'Explorer',
      provider: 'claude',
      clickable: true,
      firstSeenOrder: 0,
    }
    const entry2 = {
      key: 'n:sub-2',
      kind: 'native' as const,
      childId: 'sub-2',
      seq: 2,
      status: 'running' as const,
      origin: 'native' as const,
      title: 'Search',
      provider: 'claude',
      clickable: true,
      firstSeenOrder: 1,
    }
    const turnSubagents = {
      parentAgentId: 'p1',
      epoch: 'ep1',
      revision: 2,
      live: {
        phase: 'active' as const,
        crownMode: 'single' as const,
        suppressLastTurnSettled: true,
        waitingOnWorkers: false,
        waveKey: 'p1:u:m2:active',
        active: [entry2],
        completedKeys: ['n:sub-1'],
        runningCount: 1,
        waitingCount: 0,
        doneInActiveCount: 0,
        totalActiveCount: 1,
        completedCount: 1,
      },
      turns: {
        'u:m1': { turnKey: 'u:m1', startSeq: 1, endSeq: 2, hasRunningTool: false, entries: [entry1] },
        'u:m2': { turnKey: 'u:m2', startSeq: 3, endSeq: 4, hasRunningTool: true, entries: [entry2] },
      },
    }

    const foldedLive = foldAs([turn1User, turn1Reply, turn2User, turn2Tool], true, {}, 'quiet', {
      dockedTodos: true,
      dockedSubagents: true,
      turnSubagents,
      liveSubagents: turnSubagents.live.suppressLastTurnSettled,
    })
    const liveSubRows = foldedLive.filter((r): r is Extract<Row, { kind: 'subagents' }> => r.kind === 'subagents')
    expect(liveSubRows.map((r) => r.turnKey)).toEqual(['u:m1'])
    expect(foldedLive.map((r) => r.kind)).not.toContain('orch')

    const foldedPaginated = foldAs([turn1Reply], false, {}, 'quiet', {
      dockedTodos: true,
      dockedSubagents: true,
      turnSubagents,
      leadingTurnKey: 'u:m1',
      liveSubagents: false,
    })
    const paginatedSubRows = foldedPaginated.filter(
      (r): r is Extract<Row, { kind: 'subagents' }> => r.kind === 'subagents',
    )
    expect(paginatedSubRows.map((r) => r.turnKey)).toEqual(['u:m1'])
    expect(paginatedSubRows[0].entries).toEqual([entry1])
  })

  it('extracts canonical subagentIds without falling back to callId', () => {
    const withCanonical: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'call-1',
      name: 'Agent',
      summary: 'Explore',
      status: 'completed',
      detailType: 'sub_agent',
      detail: { type: 'sub_agent', subagentIds: [' sub-1 ', 'sub-2', 'sub-1', '', 42] },
    }
    const withoutCanonical: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'call-2',
      name: 'Agent',
      summary: 'Explore',
      status: 'completed',
      detailType: 'sub_agent',
      detail: { type: 'sub_agent' },
    }
    expect(toolSubagentIds(withCanonical)).toEqual(['sub-1', 'sub-2'])
    expect(toolSubagentIds(withoutCanonical)).toEqual([])
  })
})

describe('mergeSubTimelineItems', () => {
  it('merges consecutive assistant and reasoning entries in linear time without blank leading replies', () => {
    const items: Item[] = [
      { kind: 'assistant', text: '   ' },
      { kind: 'reasoning', text: 'step 1' },
      { kind: 'reasoning', text: ' + step 2' },
      { kind: 'assistant', text: 'Hi ' },
      { kind: 'assistant', text: 'there', at: '2026-01-01T00:00:05Z' },
      { kind: 'notice', message: 'done' },
    ]
    expect(mergeSubTimelineItems(items)).toEqual([
      { kind: 'reasoning', text: 'step 1 + step 2' },
      { kind: 'assistant', text: 'Hi there', at: '2026-01-01T00:00:05Z' },
      { kind: 'notice', message: 'done' },
    ])
  })
})

describe('batchDiffLines', () => {
  it('batches contiguous same-tone lines and respects maxChars truncation', () => {
    const result = batchDiffLines(
      [
        { kind: 'hunk', text: '@@ -1,2 +1,3 @@' },
        { kind: 'meta', text: '--- a/x' },
        { kind: 'add', text: '+line 1' },
        { kind: 'add', text: '+line 2' },
        { kind: 'del', text: '-old' },
        { kind: 'context', text: ' stay' },
      ],
      1000,
    )
    expect(result.cut).toBe(false)
    expect(result.blocks).toEqual([
      { tone: 'meta', text: '@@ -1,2 +1,3 @@\n--- a/x' },
      { tone: 'add', text: '+line 1\n+line 2' },
      { tone: 'del', text: '-old' },
      { tone: 'ctx', text: ' stay' },
    ])

    const truncated = batchDiffLines(
      [
        { kind: 'add', text: '123456' },
        { kind: 'add', text: '789012' },
      ],
      8,
    )
    expect(truncated.cut).toBe(true)
    expect(truncated.blocks).toEqual([{ tone: 'add', text: '123456' }])
  })
})

describe('markdownChunks', () => {
  it('splits large markdown at top-level boundaries without splitting inside fenced code blocks', () => {
    const codeBlock = ['```ts', 'const a = 1', '', 'const b = 2', '```'].join('\n')
    const doc = ['# First', 'para '.repeat(40), '', codeBlock, '', '# Second', 'more '.repeat(40)].join('\n')
    const chunks = markdownChunks(doc, 220)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.some((c) => c.includes(codeBlock))).toBe(true)
  })
})

describe('imageResize helpers', () => {
  it('computes bounded resize targets and normalizes filenames for jpeg and png', () => {
    expect(resizeTarget(1000, 800)).toBeNull()
    expect(resizeTarget(1179, 2556)).toBeNull()
    expect(resizeTarget(4032, 3024)).toEqual({ width: MAX_IMAGE_EDGE })
    expect(resizeTarget(1179, 3200)).toEqual({ height: MAX_IMAGE_EDGE })
    expect(jpegFileName('screenshot.png')).toBe('screenshot.jpg')
    expect(jpegFileName('photo.JPEG')).toBe('photo.JPEG')
    expect(pngFileName('photo.jpg')).toBe('photo.png')
    expect(pngFileName('diagram.PNG')).toBe('diagram.PNG')
    expect(isPngSource({ uri: 'file:///raw.png' })).toBe(true)
    expect(isPngSource({ uri: 'file:///asset?id=1', mime: 'image/png' })).toBe(true)
    expect(isPngSource({ uri: 'file:///shot.heic', screenshot: true })).toBe(true)
    expect(isPngSource({ uri: 'file:///IMG_001.HEIC', name: 'IMG_001.HEIC', mime: 'image/heic' })).toBe(false)
  })

  it('preserves lossless PNG for PNG sources and screenshots while still enforcing MAX_IMAGE_EDGE and releasing refs', async () => {
    const events: string[] = []
    const saveCalls: unknown[] = []
    let pass = 0
    manipulateImpl = () => {
      const idx = ++pass
      const ctx = {
        resize: (target: unknown) => {
          events.push(`ctx${idx}.resize:${JSON.stringify(target)}`)
          return ctx
        },
        renderAsync: async () => {
          events.push(`ctx${idx}.render`)
          return {
            width: idx === 1 ? 4032 : MAX_IMAGE_EDGE,
            height: idx === 1 ? 3024 : 1920,
            saveAsync: async (opts: unknown) => {
              saveCalls.push(opts)
              events.push(`img${idx}.save`)
              return { uri: 'file:///out.png', base64: 'QUFB' }
            },
            release: () => events.push(`img${idx}.release`),
          }
        },
        release: () => events.push(`ctx${idx}.release`),
      }
      return ctx
    }

    const result = await prepareImageAttachment({ uri: 'file:///raw.png', name: 'raw.png' })
    expect(result).toEqual({ name: 'raw.png', mime: 'image/png', data: 'QUFB', uri: 'file:///out.png' })
    expect(saveCalls).toEqual([{ format: 'png', base64: true }])
    expect(events).toEqual([
      'ctx1.render',
      'ctx1.release',
      'img1.release',
      `ctx2.resize:${JSON.stringify({ width: MAX_IMAGE_EDGE })}`,
      'ctx2.render',
      'ctx2.release',
      'img2.save',
      'img2.release',
    ])
  })

  it('encodes non-PNG photos as JPEG at IMAGE_COMPRESS and preserves PNG for screenshots even with non-PNG URIs', async () => {
    const saveCalls: unknown[] = []
    manipulateImpl = () => {
      const ctx = {
        resize: () => ctx,
        renderAsync: async () => ({
          width: 1200,
          height: 900,
          saveAsync: async (opts: { format: string }) => {
            saveCalls.push(opts)
            return { uri: opts.format === 'png' ? 'file:///shot.png' : 'file:///photo.jpg', base64: 'QkJC' }
          },
          release: () => {},
        }),
        release: () => {},
      }
      return ctx
    }

    const photo = await prepareImageAttachment({
      uri: 'file:///IMG_001.HEIC',
      width: 1200,
      height: 900,
      name: 'IMG_001.HEIC',
      mime: 'image/heic',
    })
    expect(photo).toEqual({ name: 'IMG_001.jpg', mime: 'image/jpeg', data: 'QkJC', uri: 'file:///photo.jpg' })

    const shot = await prepareImageAttachment({
      uri: 'ph://asset-123',
      width: 1179,
      height: 2556,
      name: 'screenshot.png',
      screenshot: true,
    })
    expect(shot).toEqual({ name: 'screenshot.png', mime: 'image/png', data: 'QkJC', uri: 'file:///shot.png' })

    expect(saveCalls).toEqual([
      { format: 'jpeg', compress: IMAGE_COMPRESS, base64: true },
      { format: 'png', base64: true },
    ])
  })

  it('releases context and rendered ImageRef even when saveAsync fails', async () => {
    const events: string[] = []
    manipulateImpl = () => {
      const ctx = {
        resize: () => ctx,
        renderAsync: async () => ({
          width: 800,
          height: 600,
          saveAsync: async () => {
            throw new Error('encode failed')
          },
          release: () => events.push('img.release'),
        }),
        release: () => events.push('ctx.release'),
      }
      return ctx
    }

    await expect(prepareImageAttachment({ uri: 'file:///raw.png', name: 'raw.png' })).rejects.toThrow('encode failed')
    expect(events).toEqual(['ctx.release', 'img.release'])
  })
})

describe('chipThumbs bounded cache', () => {
  it('writes thumbnails asynchronously, cleans legacy chip files, and evicts oldest beyond cap', async () => {
    storedChipFiles.set('file:///cache/chip-legacy.png', 'old')
    for (let i = 0; i < MAX_CHIP_THUMBS + 2; i++) {
      await writeChipThumb(`id-${i}`, 'image/png', `data-${i}`)
    }
    expect(storedChipFiles.has('file:///cache/chip-legacy.png')).toBe(false)
    expect(getCachedChipThumb('id-0')).toBeUndefined()
    expect(getCachedChipThumb('id-1')).toBeUndefined()
    expect(getCachedChipThumb('id-2')).toBe('file:///cache/chip-thumbs/chip-id-2.png')
    expect(storedChipFiles.has('file:///cache/chip-thumbs/chip-id-0.png')).toBe(false)
  })

  it('returns the shared in-flight promise to concurrent callers instead of undefined', async () => {
    deferredChipWrites = []
    const first = writeChipThumb('shared', 'image/png', 'AAAA')
    const second = writeChipThumb('shared', 'image/png', 'AAAA')
    expect(second).toBe(first)
    expect(chipWriteCalls).toBe(1)

    deferredChipWrites[0].resolve()
    const [uri1, uri2] = await Promise.all([first, second])
    expect(uri1).toBe('file:///cache/chip-thumbs/chip-shared.png')
    expect(uri2).toBe('file:///cache/chip-thumbs/chip-shared.png')
  })

  it('guards against clearChipThumbs mid-write so stale thumbnails are deleted and never cached', async () => {
    deferredChipWrites = []
    const pending = writeChipThumb('raced', 'image/png', 'AAAA')
    expect(deferredChipWrites).toHaveLength(1)

    clearChipThumbs()
    deferredChipWrites[0].resolve()

    await expect(pending).resolves.toBeUndefined()
    expect(getCachedChipThumb('raced')).toBeUndefined()
    expect(storedChipFiles.has('file:///cache/chip-thumbs/chip-raced.png')).toBe(false)
  })
})

describe('cachedStableAttentionSummary', () => {
  it('preserves summary reference when an unrelated agent updates', () => {
    const baseAgent = (id: string, title: string): Agent => ({
      id,
      title,
      provider: 'claude',
      cwd: '/repo',
      status: 'idle',
      pinned: false,
      archived: false,
      requiresAttention: false,
      pending: [],
      modes: [],
      lastUserMessageAt: '',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    })
    const a1 = baseAgent('a1', 'Main')
    const a2 = baseAgent('a2', 'Other')
    const snap1 = { a1, a2 }
    const snap2 = { a1, a2: { ...a2, updatedAt: '2026-01-01T00:01:00Z' } }

    const s1 = cachedStableAttentionSummary(snap1)
    const s2 = cachedStableAttentionSummary(snap2)
    expect(s2).toBe(s1)
  })
})

describe('cachedActiveTodos incremental cache', () => {
  it('reuses cached todo result across tail streaming chunks and invalidates on todo updates', () => {
    const todo1: Item = { kind: 'todo', lines: [{ text: 'Step 1', done: false }], live: false }
    const user: Item = { kind: 'user', text: 'go' }
    const items1: Item[] = [user, todo1, { kind: 'assistant', text: 'Hel' }]
    const first = cachedActiveTodos('a1', items1, undefined)
    expect(first).toEqual([{ text: 'Step 1', done: false }])

    const items2: Item[] = [user, todo1, { kind: 'assistant', text: 'Hello' }]
    const second = cachedActiveTodos('a1', items2, undefined)
    expect(second).toBe(first)

    const todoDone: Item = { kind: 'todo', lines: [{ text: 'Step 1', done: true }], live: false }
    const items3: Item[] = [user, todoDone, { kind: 'assistant', text: 'Hello' }]
    expect(cachedActiveTodos('a1', items3, undefined)).toBeNull()

    const todoNew: Item = { kind: 'todo', lines: [{ text: 'Step 2', done: false }], live: false }
    const items4: Item[] = [...items3, todoNew]
    expect(cachedActiveTodos('a1', items4, undefined)).toEqual([{ text: 'Step 2', done: false }])
  })
})
