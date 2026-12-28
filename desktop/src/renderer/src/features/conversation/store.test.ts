import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@aries/core/model'
import { client, useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { findPictures, picturesKey, useTimelineUi } from '../timeline/store'
import { scrollFindRangeIntoView } from './Find'
import { selectedTextIn, subscribeSelectionChange } from './MessageActions'
import {
  capRecord,
  commandsKey,
  keepSent,
  loadAgentWork,
  loadCommands,
  loadSubTimeline,
  mergeSubTimelineItems,
  pruneSentCache,
  sendFromComposer,
  subTimelineKey,
  type Sent,
  useConversation,
  watchElsewhere,
} from './store'
import type { Item } from '@aries/core/timeline'

type Answer = { resolve: (value: unknown) => void; reject: (error: unknown) => void }

function held() {
  const answers: Answer[] = []
  const request = vi
    .spyOn(client, 'request')
    .mockImplementation(() => new Promise((resolve, reject) => answers.push({ resolve, reject })) as never)
  return { request, answers }
}

const compact = { name: 'compact', description: 'Summarize', hint: '', skill: false }
const tidy = { name: 'tidy', description: 'Tidy up', hint: '', skill: true }
const listed = (key: string) => useConversation.getState().commands[key]

describe('loadCommands', () => {
  afterEach(() => vi.restoreAllMocks())

  it('asks again each time, one question at a time, the list known shown meanwhile', async () => {
    const { request, answers } = held()
    const key = commandsKey('a1')
    loadCommands('a1')
    expect(listed(key)).toBe('loading')
    loadCommands('a1')
    expect(request).toHaveBeenCalledTimes(1)
    answers[0].resolve({ commands: [{ name: 'compact', description: 'Summarize' }] })
    await vi.waitFor(() => expect(listed(key)).toEqual([compact]))

    loadCommands('a1')
    expect(request).toHaveBeenCalledTimes(2)
    expect(listed(key)).toEqual([compact])
    answers[1].resolve({
      commands: [
        { name: 'compact', description: 'Summarize' },
        { name: 'tidy', description: 'Tidy up', kind: 'skill' },
      ],
    })
    await vi.waitFor(() => expect(listed(key)).toEqual([compact, tidy]))
  })

  it('keeps the list known when the asking fails', async () => {
    const { answers } = held()
    const key = commandsKey(undefined, 'codex', '/w')
    loadCommands(undefined, 'codex', '/w')
    answers[0].resolve({ commands: [{ name: 'compact', description: 'Summarize' }] })
    await vi.waitFor(() => expect(listed(key)).toEqual([compact]))
    loadCommands(undefined, 'codex', '/w')
    answers[1].reject(new Error('timed out'))
    await new Promise((done) => setTimeout(done, 0))
    expect(listed(key)).toEqual([compact])
  })

  it('ignores stale loadAgentWork snapshots superseded by newer loads', async () => {
    const { answers } = held()
    loadAgentWork('a-race')
    loadAgentWork('a-race')
    answers[2].resolve({
      subagents: [{ id: 's-new', parentAgentId: 'a-race', title: 'New', status: 'completed' }],
    })
    answers[3].resolve({ items: [] })
    await vi.waitFor(() => expect(useConversation.getState().subagents['a-race']?.map((s) => s.id)).toEqual(['s-new']))

    answers[0].resolve({
      subagents: [{ id: 's-stale', parentAgentId: 'a-race', title: 'Stale', status: 'running' }],
    })
    answers[1].resolve({ items: [] })
    await new Promise((done) => setTimeout(done, 0))
    expect(useConversation.getState().subagents['a-race']?.map((s) => s.id)).toEqual(['s-new'])
  })
})

describe('sub-timeline merging & cache bounds', () => {
  it('merges consecutive assistant and reasoning deltas in O(N) while dropping blank assistant starts', () => {
    const items: Item[] = [
      { kind: 'assistant', text: '   ' },
      { kind: 'reasoning', text: 'think ' },
      { kind: 'reasoning', text: 'more' },
      { kind: 'assistant', text: 'Hello', at: '2026-01-01T00:00:00Z' },
      { kind: 'assistant', text: ' world', at: '2026-01-01T00:00:01Z' },
      { kind: 'user', text: 'next' },
    ]
    expect(mergeSubTimelineItems(items)).toEqual([
      { kind: 'reasoning', text: 'think more' },
      { kind: 'assistant', text: 'Hello world', at: '2026-01-01T00:00:01Z' },
      { kind: 'user', text: 'next' },
    ])
  })

  it('caps subTimelines while preserving the active keepKey and bounds sent caches', () => {
    const map: Record<string, number> = {}
    for (let i = 0; i < 25; i++) map[`sub-${i}`] = i
    const capped = capRecord(map, 20, 'sub-0')
    expect(Object.keys(capped)).toHaveLength(20)
    expect('sub-0' in capped).toBe(true)
    expect('sub-1' in capped).toBe(false)
    expect('sub-24' in capped).toBe(true)

    const sent: Record<string, Sent> = {}
    const sentByText: Record<string, Sent> = {}
    for (let i = 0; i < 100; i++) {
      const entry: Sent = { thumbs: [], images: [`img-${i}`], imageNames: [], files: [] }
      sent[`m-${i}`] = entry
      sentByText[`text-${i}`] = entry
    }
    const pruned = pruneSentCache(sent, sentByText, 80)
    expect(Object.keys(pruned.sent)).toHaveLength(80)
    expect(Object.keys(pruned.sentByText)).toHaveLength(80)
    expect('m-0' in pruned.sent).toBe(false)
    expect('text-0' in pruned.sentByText).toBe(false)
    expect('m-99' in pruned.sent).toBe(true)
  })

  it('populates sent cache synchronously, retains bounded full-res LRU until persisted, and prunes removed agents', async () => {
    const prevWin = globalThis.window
    const resolvers = new Map<string, { resolve: () => void; reject: (err: Error) => void }>()
    const keep = vi.fn(
      (messageId: string) =>
        new Promise<void>((resolve, reject) => {
          resolvers.set(messageId, { resolve, reject })
        }),
    )
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { aries: { pictures: { keep, find: vi.fn(async () => []) } } },
    })

    const mk = (id: string): Agent => ({
      id,
      provider: 'claude',
      cwd: '/repo',
      title: id,
      status: 'idle',
      archived: false,
      pinned: false,
      requiresAttention: false,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      lastUserMessageAt: '2026-01-01T00:00:00Z',
      modes: [],
      pending: [],
    })
    useApp.setState({ agents: { a1: mk('a1'), a2: mk('a2') } })
    useConversation.setState({ sent: {}, sentByText: {} })

    try {
      const first = keepSent(
        'msg-1',
        'hello-1',
        [{ name: 'pic1.png', mime: 'image/png', data: 'AAAA' }],
        ['doc.txt'],
        'a1',
      )
      const immediate = useConversation.getState().sent['msg-1']
      expect(immediate?.thumbs).toEqual(['data:image/png;base64,AAAA'])
      expect(immediate?.images).toEqual(['data:image/png;base64,AAAA'])
      expect(immediate?.files).toEqual(['doc.txt'])

      const tasks: Promise<void>[] = [first]
      for (let i = 2; i <= 7; i++) {
        tasks.push(
          keepSent(`msg-${i}`, `hello-${i}`, [{ name: `pic${i}.png`, mime: 'image/png', data: `D${i}` }], [], 'a1'),
        )
      }

      for (let i = 2; i <= 7; i++) resolvers.get(`msg-${i}`)?.resolve()
      await Promise.all(tasks.slice(1))
      expect(useConversation.getState().sent['msg-1']?.images).toEqual(['data:image/png;base64,AAAA'])

      resolvers.get('msg-1')?.resolve()
      await first
      expect(useConversation.getState().sent['msg-1']?.images).toEqual([])
      expect(useConversation.getState().sentByText['hello-1']?.images).toEqual([])
      expect(useConversation.getState().sent['msg-1']?.thumbs).toHaveLength(1)
      for (let i = 2; i <= 7; i++) {
        expect(useConversation.getState().sent[`msg-${i}`]?.images).toEqual([`data:image/png;base64,D${i}`])
      }

      const failTask = keepSent('msg-8', 'hello-8', [{ name: 'pic8.png', mime: 'image/png', data: 'D8' }], [], 'a1')
      expect(useConversation.getState().sent['msg-2']?.images).toEqual([])
      expect(useConversation.getState().sentByText['hello-2']?.images).toEqual([])
      resolvers.get('msg-8')?.reject(new Error('disk full'))
      await failTask
      expect(useConversation.getState().sent['msg-8']?.images).toEqual(['data:image/png;base64,D8'])

      useConversation.setState((s) => ({
        subagents: {
          ...s.subagents,
          a1: [{ id: 'sub-1', parentId: 'a1', title: 'S1', subtitle: '', status: 'completed', swarm: false }],
          a2: [{ id: 'sub-2', parentId: 'a2', title: 'S2', subtitle: '', status: 'completed', swarm: false }],
        },
        subTimelines: {
          ...s.subTimelines,
          [subTimelineKey('a1', 'sub-1')]: { items: [], loading: false },
          [subTimelineKey('a2', 'sub-2')]: { items: [], loading: false },
        },
        background: { ...s.background, a1: [], a2: [] },
        commands: { ...s.commands, a1: [], a2: [] },
        queues: { ...s.queues, a1: [], a2: [] },
      }))

      useApp.setState({ agents: { a2: mk('a2') } })
      const st = useConversation.getState()
      expect(st.subagents.a1).toBeUndefined()
      expect(st.subTimelines[subTimelineKey('a1', 'sub-1')]).toBeUndefined()
      expect(st.background.a1).toBeUndefined()
      expect(st.commands.a1).toBeUndefined()
      expect(st.queues.a1).toBeUndefined()
      expect(st.sent['msg-1']).toBeUndefined()
      expect(st.sent['msg-8']).toBeUndefined()
      expect(st.subagents.a2).toHaveLength(1)
      expect(st.subTimelines[subTimelineKey('a2', 'sub-2')]).toBeDefined()
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin })
    }
  })

  it('pauses watchElsewhere polling while document is hidden and refreshes immediately when visible', () => {
    vi.useFakeTimers()
    const listeners = new Set<() => void>()
    let hidden = false
    const prevDoc = globalThis.document
    const prevWin = globalThis.window
    const claudeBackgroundSessions = vi.fn(async () => ['sess-1'])
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        get hidden() {
          return hidden
        },
        addEventListener: (_: string, fn: () => void) => listeners.add(fn),
        removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
      },
    })
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { aries: { claudeBackgroundSessions } },
    })
    const mk = (id: string): Agent => ({
      id,
      provider: 'claude',
      cwd: '/repo',
      title: id,
      sessionId: 'sess-1',
      status: 'idle',
      archived: false,
      pinned: false,
      requiresAttention: false,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      lastUserMessageAt: '2026-01-01T00:00:00Z',
      modes: [],
      pending: [],
    })
    useApp.setState({ agents: { a1: mk('a1') } })
    const stop = watchElsewhere()
    try {
      expect(claudeBackgroundSessions).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(5000)
      expect(claudeBackgroundSessions).toHaveBeenCalledTimes(2)

      hidden = true
      for (const fn of listeners) fn()
      vi.advanceTimersByTime(20_000)
      expect(claudeBackgroundSessions).toHaveBeenCalledTimes(2)

      hidden = false
      for (const fn of listeners) fn()
      expect(claudeBackgroundSessions).toHaveBeenCalledTimes(3)
    } finally {
      stop()
      vi.useRealTimers()
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc })
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin })
    }
  })

  it('clears empty cached pictures and retries in-flight findPictures after keepSent finishes writing to disk', async () => {
    const prevWin = globalThis.window
    let resolveKeepA!: () => void
    let resolveKeepB!: () => void
    let resolveFindB!: (value: string[]) => void
    let savedA = false
    let savedB = false
    let findBCalls = 0
    const keep = vi.fn((messageId: string) => {
      if (messageId === 'pic-a') {
        return new Promise<void>((resolve) => {
          resolveKeepA = () => {
            savedA = true
            resolve()
          }
        })
      }
      return new Promise<void>((resolve) => {
        resolveKeepB = () => {
          savedB = true
          resolve()
        }
      })
    })
    const find = vi.fn((_cwd: string, messageId: string) => {
      if (messageId === 'pic-a') return Promise.resolve(savedA ? ['data:image/png;base64,FULL_A'] : [])
      findBCalls += 1
      if (findBCalls === 1) {
        return new Promise<string[]>((resolve) => {
          resolveFindB = resolve
        })
      }
      return Promise.resolve(savedB ? ['data:image/png;base64,FULL_B'] : [])
    })
    vi.spyOn(client, 'request').mockResolvedValue({ images: [] })
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { aries: { pictures: { keep, find } } },
    })

    const mk = (id: string): Agent => ({
      id,
      provider: 'claude',
      cwd: '/repo',
      title: id,
      status: 'idle',
      archived: false,
      pinned: false,
      requiresAttention: false,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      lastUserMessageAt: '2026-01-01T00:00:00Z',
      modes: [],
      pending: [],
    })
    useApp.setState({ agents: { a1: mk('a1') } })
    useTimelineUi.setState({ pictures: {} })

    try {
      const keepA = keepSent('pic-a', 'see a', [{ name: 'a.png', mime: 'image/png', data: 'AAAA' }], [], 'a1')
      findPictures('/repo', 'a1', 'pic-a', 'see a')
      const keyA = picturesKey('pic-a', 'see a')
      await vi.waitFor(() => expect(useTimelineUi.getState().pictures[keyA]).toEqual([]))

      resolveKeepA()
      await keepA
      expect(keyA in useTimelineUi.getState().pictures).toBe(false)

      findPictures('/repo', 'a1', 'pic-a', 'see a')
      await vi.waitFor(() => expect(useTimelineUi.getState().pictures[keyA]).toEqual(['data:image/png;base64,FULL_A']))

      const keepB = keepSent('pic-b', 'see b', [{ name: 'b.png', mime: 'image/png', data: 'BBBB' }], [], 'a1')
      findPictures('/repo', 'a1', 'pic-b', 'see b')
      const keyB = picturesKey('pic-b', 'see b')
      resolveKeepB()
      await keepB
      resolveFindB([])
      await vi.waitFor(() => expect(useTimelineUi.getState().pictures[keyB]).toEqual(['data:image/png;base64,FULL_B']))
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin })
    }
  })

  it('bails out of keepSent when the owning agent is removed mid-flight while preserving concurrent live writes', async () => {
    const prevWin = globalThis.window
    const resolvers = new Map<string, () => void>()
    const keep = vi.fn(
      (messageId: string) =>
        new Promise<void>((resolve) => {
          resolvers.set(messageId, resolve)
        }),
    )
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { aries: { pictures: { keep, find: vi.fn(async () => []) } } },
    })

    const mk = (id: string): Agent => ({
      id,
      provider: 'claude',
      cwd: '/repo',
      title: id,
      status: 'idle',
      archived: false,
      pinned: false,
      requiresAttention: false,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      lastUserMessageAt: '2026-01-01T00:00:00Z',
      modes: [],
      pending: [],
    })
    useApp.setState({ agents: { gone: mk('gone'), live: mk('live') } })
    useConversation.setState({ sent: {}, sentByText: {} })

    try {
      const goneTask = keepSent('msg-gone', 'bye', [{ name: 'g.png', mime: 'image/png', data: 'GGGG' }], [], 'gone')
      const liveOne = keepSent('msg-live-1', 'one', [{ name: '1.png', mime: 'image/png', data: '1111' }], [], 'live')
      const liveTwo = keepSent('msg-live-2', 'two', [{ name: '2.png', mime: 'image/png', data: '2222' }], [], 'live')

      useApp.setState({ agents: { live: mk('live') } })

      resolvers.get('msg-gone')?.()
      await goneTask
      expect(useConversation.getState().sent['msg-gone']).toBeUndefined()
      expect(useConversation.getState().sentByText.bye).toBeUndefined()

      resolvers.get('msg-live-1')?.()
      await liveOne
      resolvers.get('msg-live-2')?.()
      await liveTwo
      expect(useConversation.getState().sent['msg-live-1']).toBeDefined()
      expect(useConversation.getState().sent['msg-live-2']).toBeDefined()
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin })
    }
  })
})

describe('scrollFindRangeIntoView', () => {
  it('uses scrollIntoView when content-visibility:auto yields a zero-sized range rect, else scrolls the container', () => {
    const scrollIntoView = vi.fn()
    const scrollTo = vi.fn()
    const root = {
      scrollTop: 100,
      getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600, left: 0, right: 800, width: 800 }),
      scrollTo,
    } as unknown as HTMLElement

    const hiddenRange = {
      getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, bottom: 0, left: 0, right: 0 }),
      startContainer: { parentElement: { scrollIntoView } },
    } as unknown as Range
    scrollFindRangeIntoView(hiddenRange, root)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' })
    expect(scrollTo).not.toHaveBeenCalled()

    const offscreenRange = {
      getBoundingClientRect: () => ({ width: 40, height: 16, top: 900, bottom: 916, left: 10, right: 50 }),
      startContainer: { parentElement: { scrollIntoView } },
    } as unknown as Range
    scrollFindRangeIntoView(offscreenRange, root)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollTo).toHaveBeenCalledWith({ top: 800, behavior: 'smooth' })

    const visibleRange = {
      getBoundingClientRect: () => ({ width: 40, height: 16, top: 200, bottom: 216, left: 10, right: 50 }),
      startContainer: { parentElement: { scrollIntoView } },
    } as unknown as Range
    scrollFindRangeIntoView(visibleRange, root)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollTo).toHaveBeenCalledTimes(1)
  })
})

describe('MessageActions selection tracking and clipping', () => {
  it('shares a single document selectionchange listener and cleans it up at zero subscribers', () => {
    const prevDoc = globalThis.document
    const added: Record<string, Set<() => void>> = {}
    const addEventListener = vi.fn((type: string, fn: () => void) => {
      ;(added[type] ??= new Set()).add(fn)
    })
    const removeEventListener = vi.fn((type: string, fn: () => void) => {
      added[type]?.delete(fn)
    })
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { addEventListener, removeEventListener },
    })
    try {
      const a = vi.fn()
      const b = vi.fn()
      const offA = subscribeSelectionChange(a)
      const offB = subscribeSelectionChange(b)
      expect(addEventListener).toHaveBeenCalledTimes(1)

      for (const fn of added.selectionchange ?? []) fn()
      expect(a).toHaveBeenCalledTimes(1)
      expect(b).toHaveBeenCalledTimes(1)

      offA()
      expect(removeEventListener).not.toHaveBeenCalled()
      for (const fn of added.selectionchange ?? []) fn()
      expect(a).toHaveBeenCalledTimes(1)
      expect(b).toHaveBeenCalledTimes(2)

      offB()
      expect(removeEventListener).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc })
    }
  })

  it('extracts intersecting selection text while ignoring data-find-skip and empty boundary intersections', () => {
    const prevWin = globalThis.window
    const prevDoc = globalThis.document
    const prevRange = globalThis.Range

    interface FakeNode {
      nodeType: number
      tagName?: string
      nodeValue?: string
      attrs?: Record<string, string>
      classes?: Set<string>
      firstChild: FakeNode | null
      nextSibling: FakeNode | null
      hasAttribute: (k: string) => boolean
      classList: { contains: (c: string) => boolean }
    }

    const textNode = (value: string): FakeNode => ({
      nodeType: 3,
      nodeValue: value,
      firstChild: null,
      nextSibling: null,
      hasAttribute: () => false,
      classList: { contains: () => false },
    })

    const elemNode = (
      tagName: string,
      children: FakeNode[],
      attrs: Record<string, string> = {},
      classes: string[] = [],
    ): FakeNode => {
      for (let i = 0; i < children.length - 1; i++) children[i].nextSibling = children[i + 1]
      return {
        nodeType: 1,
        tagName,
        attrs,
        classes: new Set(classes),
        firstChild: children[0] ?? null,
        nextSibling: null,
        hasAttribute: (k: string) => k in attrs,
        classList: { contains: (c: string) => classes.includes(c) },
      }
    }

    const fragment = (children: FakeNode[]): FakeNode => {
      for (let i = 0; i < children.length - 1; i++) children[i].nextSibling = children[i + 1]
      return {
        nodeType: 11,
        firstChild: children[0] ?? null,
        nextSibling: null,
        hasAttribute: () => false,
        classList: { contains: () => false },
      }
    }

    type MockRangeState = {
      start: number
      end: number
      intersects: (node: unknown) => boolean
      text: string
      slice: (start: number, end: number) => FakeNode
    }

    let currentRange!: MockRangeState
    const rootBounds = new Map<unknown, [number, number]>()
    const rootA = { contains: () => false } as unknown as HTMLElement
    const rootB = { contains: () => false } as unknown as HTMLElement
    rootBounds.set(rootA, [0, 10])
    rootBounds.set(rootB, [10, 20])

    const makeRange = (start = 0, end = 0) => {
      const r = {
        startContainer: { pos: start },
        startOffset: start,
        endContainer: { pos: end },
        endOffset: end,
        commonAncestorContainer: {},
        get collapsed() {
          return this.startOffset >= this.endOffset
        },
        intersectsNode: (node: unknown) => currentRange.intersects(node),
        selectNodeContents(node: unknown) {
          const [s, e] = rootBounds.get(node) ?? [0, 0]
          this.startContainer = { pos: s }
          this.startOffset = s
          this.endContainer = { pos: e }
          this.endOffset = e
        },
        cloneRange() {
          return makeRange(this.startOffset, this.endOffset)
        },
        setStart(c: { pos: number }, o: number) {
          this.startContainer = c
          this.startOffset = o
        },
        setEnd(c: { pos: number }, o: number) {
          this.endContainer = c
          this.endOffset = o
        },
        compareBoundaryPoints(how: number, other: { startOffset: number; endOffset: number }) {
          if (how === 0) return Math.sign(this.startOffset - other.startOffset)
          if (how === 2) return Math.sign(this.endOffset - other.endOffset)
          return 0
        },
        cloneContents() {
          return currentRange.slice(this.startOffset, this.endOffset)
        },
      }
      return r
    }

    Object.defineProperty(globalThis, 'Range', {
      configurable: true,
      value: { START_TO_START: 0, START_TO_END: 1, END_TO_END: 2, END_TO_START: 3 },
    })
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { createRange: () => makeRange() },
    })
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        getSelection: () => ({
          isCollapsed: false,
          rangeCount: 1,
          getRangeAt: () => makeRange(currentRange.start, currentRange.end),
          toString: () => currentRange.text,
        }),
      },
    })

    try {
      currentRange = {
        start: 3,
        end: 10,
        intersects: (node) => node === rootA || node === rootB,
        text: 'triple clicked line',
        slice: (s, e) => {
          if (s === 3 && e === 10) {
            return fragment([
              elemNode('P', [textNode('triple clicked line')]),
              elemNode('DIV', [textNode('15:39')], { 'data-find-skip': '' }, ['select-none']),
            ])
          }
          return fragment([])
        },
      }
      expect(selectedTextIn(rootA)).toBe('triple clicked line')
      expect(selectedTextIn(rootB)).toBeNull()

      currentRange = {
        start: 5,
        end: 15,
        intersects: (node) => node === rootA || node === rootB,
        text: 'tail of A\nhead of B',
        slice: (s, e) => {
          if (s === 5 && e === 10) {
            return fragment([
              elemNode('P', [textNode('tail of A')]),
              elemNode('DIV', [textNode('15:39')], { 'data-find-skip': '' }),
            ])
          }
          if (s === 10 && e === 15) {
            return fragment([elemNode('P', [textNode('head of B')])])
          }
          return fragment([])
        },
      }
      expect(selectedTextIn(rootA)).toBe('tail of A')
      expect(selectedTextIn(rootB)).toBe('head of B')
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin })
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc })
      Object.defineProperty(globalThis, 'Range', { configurable: true, value: prevRange })
    }
  })
})

describe('waiting on workers queueing', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    useConversation.setState({ queues: {}, held: {}, sendNextAs: null })
  })

  const makeAgent = (patch: Partial<Agent> = {}): Agent => ({
    id: 'parent-1',
    provider: 'claude',
    cwd: '/repo',
    title: 'Parent',
    status: 'idle',
    archived: false,
    pinned: false,
    requiresAttention: false,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    lastUserMessageAt: '2026-01-01T00:00:00Z',
    modes: [],
    pending: [],
    ...patch,
  })

  it('queues under queue mode while waiting on workers and flushes only after workers and synthesis finish', async () => {
    const request = vi.spyOn(client, 'request').mockResolvedValue({})
    const prevBehavior = useSettings.getState().sendBehavior
    useSettings.setState({ sendBehavior: 'queue' })
    const waiting = makeAgent({ status: 'idle', waitingOnWorkers: 2 })
    useApp.setState({ agents: { [waiting.id]: waiting } })
    try {
      expect(sendFromComposer(waiting, 'Next step after workers')).toBe(true)
      expect(useConversation.getState().queues[waiting.id]).toHaveLength(1)
      expect(request).not.toHaveBeenCalled()

      useApp.setState({ agents: { [waiting.id]: makeAgent({ status: 'running', waitingOnWorkers: 0 }) } })
      expect(useConversation.getState().queues[waiting.id]).toHaveLength(1)
      expect(request).not.toHaveBeenCalled()

      useApp.setState({ agents: { [waiting.id]: makeAgent({ status: 'idle', waitingOnWorkers: 0 }) } })
      await vi.waitFor(() => expect(useConversation.getState().queues[waiting.id]).toEqual([]))
      expect(request).toHaveBeenCalledWith(
        'send_agent_message_request',
        expect.objectContaining({ agentId: waiting.id, text: 'Next step after workers' }),
      )
    } finally {
      useSettings.setState({ sendBehavior: prevBehavior })
    }
  })

  it('sends immediately without activeTurnBehavior hint when parent is idle-waiting under steer mode', async () => {
    const request = vi.spyOn(client, 'request').mockResolvedValue({})
    const prevBehavior = useSettings.getState().sendBehavior
    useSettings.setState({ sendBehavior: 'steer' })
    const waiting = makeAgent({ status: 'idle', waitingOnWorkers: 1 })
    useApp.setState({ agents: { [waiting.id]: waiting } })
    try {
      expect(sendFromComposer(waiting, 'Start now')).toBe(true)
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
      const payload = request.mock.calls[0]?.[1] as Record<string, unknown>
      expect(payload.agentId).toBe(waiting.id)
      expect(payload.text).toBe('Start now')
      expect(payload.activeTurnBehavior).toBeUndefined()
    } finally {
      useSettings.setState({ sendBehavior: prevBehavior })
    }
  })

  it('drops in-flight loadAgentWork and stale loadSubTimeline responses after removal or newer refreshes', async () => {
    const mk = (id: string): Agent => makeAgent({ id })
    let resolveSubs!: (v: Record<string, unknown>) => void
    let resolveBg!: (v: Record<string, unknown>) => void
    let resolveSubTl1!: (v: Record<string, unknown>) => void
    let resolveSubTl2!: (v: Record<string, unknown>) => void
    let subTlCalls = 0
    vi.spyOn(client, 'request').mockImplementation((type) => {
      if (type === 'agent.provider_subagents.list.request') {
        return new Promise((r) => {
          resolveSubs = r
        })
      }
      if (type === 'agent.background_work.list.request') {
        return new Promise((r) => {
          resolveBg = r
        })
      }
      if (type === 'agent.provider_subagents.timeline.get.request') {
        subTlCalls += 1
        if (subTlCalls === 1) {
          return new Promise((r) => {
            resolveSubTl1 = r
          })
        }
        return new Promise((r) => {
          resolveSubTl2 = r
        })
      }
      return Promise.resolve({})
    })

    useApp.setState({ agents: { gone: mk('gone'), live: mk('live') } })
    useConversation.setState({ subagents: {}, background: {}, subTimelines: {} })

    loadAgentWork('gone')
    useApp.setState({ agents: { live: mk('live') } })

    resolveSubs({
      subagents: [{ id: 's1', parentAgentId: 'gone', title: 'Stale', status: 'completed' }],
    })
    resolveBg({ items: [{ id: 'bg1', kind: 'shell', status: 'running', summary: 'stale' }] })
    await Promise.resolve()
    await Promise.resolve()

    expect(useConversation.getState().subagents.gone).toBeUndefined()
    expect(useConversation.getState().background.gone).toBeUndefined()

    const pQuiet1 = loadSubTimeline('live', 'sub-1', true)
    const pQuietCoalesced = loadSubTimeline('live', 'sub-1', true)
    await pQuietCoalesced
    expect(subTlCalls).toBe(1)

    const pExplicit = loadSubTimeline('live', 'sub-1', false)
    expect(subTlCalls).toBe(2)
    resolveSubTl2({ rows: [{ item: { type: 'assistant_message', text: 'fresh' } }] })
    await pExplicit
    resolveSubTl1({ rows: [{ item: { type: 'assistant_message', text: 'stale' } }] })
    await pQuiet1

    const items = useConversation.getState().subTimelines[subTimelineKey('live', 'sub-1')]?.items ?? []
    expect(items).toHaveLength(1)
    expect(items[0]?.kind === 'assistant' && items[0].text).toBe('fresh')
  })
})
