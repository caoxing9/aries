import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@aries/core/model'
import { itemOf, stableItemId } from '@aries/core/timeline'
import {
  bufferStreamItem,
  evictTimelines,
  flushPendingStreams,
  removeAgent,
  scheduleStreamFlush,
  setDraft,
  type Timeline,
  upsertAgent,
  useApp,
} from './app'

const mkTimeline = (): Timeline => ({ items: [], hasOlder: false, loading: false, loadingOlder: false })
const mkAgent = (id: string, status: Agent['status'] = 'idle'): Agent => ({
  id,
  workspaceId: 'w1',
  title: id,
  provider: 'claude',
  cwd: '/repo',
  modes: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  status,
  requiresAttention: false,
  archived: false,
  pinned: false,
  pending: [],
  lastUserMessageAt: '',
})

describe('evictTimelines', () => {
  it('evicts oldest idle timelines beyond max while keeping protected and running timelines', () => {
    const timelines: Record<string, Timeline> = {}
    const agents: Record<string, Agent> = {}
    const order = new Set<string>()
    for (let i = 0; i < 35; i++) {
      const id = `a${i}`
      timelines[id] = mkTimeline()
      agents[id] = mkAgent(id, i === 1 ? 'running' : 'idle')
      order.add(id)
    }

    const result = evictTimelines(timelines, agents, order, new Set(['a0']), 30)
    expect(Object.keys(result)).toHaveLength(30)
    expect('a0' in result).toBe(true)
    expect('a1' in result).toBe(true)
    expect('a2' in result).toBe(false)
    expect('a6' in result).toBe(false)
    expect('a7' in result).toBe(true)
    expect('a34' in result).toBe(true)
  })
})

describe('stream coalescing and agent removal cleanup', () => {
  beforeEach(() => {
    flushPendingStreams()
    useApp.setState({ agents: {}, timelines: {}, drafts: {}, boards: {} })
  })

  afterEach(() => {
    flushPendingStreams()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('coalesces buffered assistant and reasoning deltas into a single flush preserving cursor and whitespace rules', () => {
    const agentId = 'stream-1'
    useApp.setState({
      timelines: {
        [agentId]: {
          items: [{ kind: 'user', text: 'hello' }],
          hasOlder: false,
          endCursor: { epoch: 'e1', seq: 1 },
          loading: false,
          loadingOlder: false,
        },
      },
    })

    let notifications = 0
    const unsub = useApp.subscribe(() => {
      notifications += 1
    })

    expect(bufferStreamItem(agentId, { kind: 'assistant', text: '   ' }, { epoch: 'e1', seq: 2 })).toBe(true)
    expect(bufferStreamItem(agentId, { kind: 'assistant', text: 'Hello' }, { epoch: 'e1', seq: 3 })).toBe(true)
    expect(bufferStreamItem(agentId, { kind: 'assistant', text: ' world' }, { epoch: 'e1', seq: 4 })).toBe(true)
    expect(bufferStreamItem(agentId, { kind: 'assistant', text: ' duplicate' }, { epoch: 'e1', seq: 4 })).toBe(false)
    expect(bufferStreamItem(agentId, { kind: 'assistant', text: '!' }, { epoch: 'e1', seq: 5 })).toBe(true)
    expect(notifications).toBe(0)

    flushPendingStreams(agentId)
    unsub()

    expect(notifications).toBe(1)
    const tl = useApp.getState().timelines[agentId]
    expect(tl.items).toEqual([
      { kind: 'user', text: 'hello' },
      { kind: 'assistant', text: 'Hello world!', at: undefined },
    ])
    expect(tl.endCursor).toEqual({ epoch: 'e1', seq: 5 })
    expect(tl.gap).toBeUndefined()
  })

  it('preserves stableItemId across multi-item 32ms batches for updated and newly started items', () => {
    const agentId = 'stream-stable-id'
    const user = itemOf({ type: 'user_message', text: 'run', messageId: 'm1' })!
    const toolRunning = itemOf({
      type: 'tool_call',
      callId: 'c1',
      name: 'Bash',
      status: 'running',
      detail: { type: 'shell', command: 'ls' },
    })!
    const existingAssistant = itemOf({ type: 'assistant_message', text: 'Working' })!
    const toolId = stableItemId(toolRunning)
    const assistantId = stableItemId(existingAssistant)
    expect(toolId).toBeDefined()
    expect(assistantId).toBeDefined()

    useApp.setState({
      timelines: {
        [agentId]: {
          items: [user, toolRunning, existingAssistant],
          hasOlder: false,
          endCursor: { epoch: 'e1', seq: 3 },
          loading: false,
          loadingOlder: false,
        },
      },
    })

    const toolDone = itemOf({
      type: 'tool_call',
      callId: 'c1',
      name: 'Bash',
      status: 'completed',
      detail: { type: 'shell', command: 'ls' },
    })!
    const spaceDelta = itemOf({ type: 'assistant_message', text: ' ' })!
    const tailDelta = itemOf({ type: 'assistant_message', text: 'done' })!
    const firstReasoning = itemOf({ type: 'reasoning', text: 'step 1 ' })!
    const secondReasoning = itemOf({ type: 'reasoning', text: 'step 2' })!
    const reasoningId = stableItemId(firstReasoning)
    const freshAssistantFirst = itemOf({ type: 'assistant_message', text: 'Final' })!
    const freshAssistantSecond = itemOf({ type: 'assistant_message', text: ' answer' })!
    const freshAssistantId = stableItemId(freshAssistantFirst)

    expect(bufferStreamItem(agentId, toolDone, { epoch: 'e1', seq: 4 })).toBe(true)
    expect(bufferStreamItem(agentId, spaceDelta, { epoch: 'e1', seq: 5 })).toBe(true)
    expect(bufferStreamItem(agentId, tailDelta, { epoch: 'e1', seq: 6 })).toBe(true)
    expect(bufferStreamItem(agentId, firstReasoning, { epoch: 'e1', seq: 7 })).toBe(true)
    expect(bufferStreamItem(agentId, secondReasoning, { epoch: 'e1', seq: 8 })).toBe(true)
    expect(bufferStreamItem(agentId, freshAssistantFirst, { epoch: 'e1', seq: 9 })).toBe(true)
    expect(bufferStreamItem(agentId, freshAssistantSecond, { epoch: 'e1', seq: 10 })).toBe(true)

    flushPendingStreams(agentId)

    const items = useApp.getState().timelines[agentId].items
    expect(items).toHaveLength(5)
    expect(items[1]).toMatchObject({ kind: 'tool', callId: 'c1', status: 'completed' })
    expect(stableItemId(items[1])).toBe(toolId)
    expect(items[2]).toMatchObject({ kind: 'assistant', text: 'Working done' })
    expect(stableItemId(items[2])).toBe(assistantId)
    expect(items[3]).toMatchObject({ kind: 'reasoning', text: 'step 1 step 2' })
    expect(stableItemId(items[3])).toBe(reasoningId)
    expect(items[4]).toMatchObject({ kind: 'assistant', text: 'Final answer' })
    expect(stableItemId(items[4])).toBe(freshAssistantId)
  })

  it('keeps whitespace-only assistant deltas after an in-place earlier tool update in the same batch', () => {
    const agentId = 'stream-ws-after-tool'
    const toolRunning = itemOf({
      type: 'tool_call',
      callId: 'c1',
      name: 'Bash',
      status: 'running',
      detail: { type: 'shell', command: 'echo' },
    })!
    const assistant = itemOf({ type: 'assistant_message', text: 'Hello' })!
    const assistantId = stableItemId(assistant)

    useApp.setState({
      timelines: {
        [agentId]: {
          items: [toolRunning, assistant],
          hasOlder: false,
          endCursor: { epoch: 'e1', seq: 2 },
          loading: false,
          loadingOlder: false,
        },
      },
    })

    const toolDone = itemOf({
      type: 'tool_call',
      callId: 'c1',
      name: 'Bash',
      status: 'completed',
      detail: { type: 'shell', command: 'echo' },
    })!
    expect(bufferStreamItem(agentId, toolDone, { epoch: 'e1', seq: 3 })).toBe(true)
    expect(bufferStreamItem(agentId, { kind: 'assistant', text: ' ' }, { epoch: 'e1', seq: 4 })).toBe(true)
    flushPendingStreams(agentId)

    expect(bufferStreamItem(agentId, { kind: 'assistant', text: 'world' }, { epoch: 'e1', seq: 5 })).toBe(true)
    flushPendingStreams(agentId)

    const items = useApp.getState().timelines[agentId].items
    expect(items[1]).toMatchObject({ kind: 'assistant', text: 'Hello world' })
    expect(stableItemId(items[1])).toBe(assistantId)
  })

  it('drops leading whitespace assistant deltas after a newly appended non-assistant item while keeping the first content ID', () => {
    const agentId = 'stream-ws-after-new-tool'
    useApp.setState({
      timelines: {
        [agentId]: {
          items: [{ kind: 'user', text: 'go' }],
          hasOlder: false,
          endCursor: { epoch: 'e1', seq: 1 },
          loading: false,
          loadingOlder: false,
        },
      },
    })
    const newTool = itemOf({
      type: 'tool_call',
      callId: 'c-new',
      name: 'Bash',
      status: 'running',
      detail: { type: 'shell', command: 'pwd' },
    })!
    const firstText = itemOf({ type: 'assistant_message', text: 'Hi' })!
    const firstTextId = stableItemId(firstText)

    expect(bufferStreamItem(agentId, newTool, { epoch: 'e1', seq: 2 })).toBe(true)
    expect(bufferStreamItem(agentId, { kind: 'assistant', text: '   ' }, { epoch: 'e1', seq: 3 })).toBe(true)
    expect(bufferStreamItem(agentId, firstText, { epoch: 'e1', seq: 4 })).toBe(true)
    expect(bufferStreamItem(agentId, { kind: 'assistant', text: '!' }, { epoch: 'e1', seq: 5 })).toBe(true)
    flushPendingStreams(agentId)

    const items = useApp.getState().timelines[agentId].items
    expect(items).toHaveLength(3)
    expect(items[2]).toMatchObject({ kind: 'assistant', text: 'Hi!' })
    expect(stableItemId(items[2])).toBe(firstTextId)
  })

  it('schedules rAF directly when visible, flushes immediately on hide, and coalesces via setTimeout while hidden', () => {
    vi.useFakeTimers()
    const listeners = new Set<() => void>()
    let hidden = false
    const frames = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    const cancelRaf = vi.fn((id: number) => {
      frames.delete(id)
    })
    const requestRaf = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++
      frames.set(id, cb)
      return id
    })
    const prevDoc = globalThis.document
    const prevRaf = globalThis.requestAnimationFrame
    const prevCancelRaf = globalThis.cancelAnimationFrame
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
    Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: requestRaf })
    Object.defineProperty(globalThis, 'cancelAnimationFrame', { configurable: true, value: cancelRaf })

    try {
      const agentId = 'stream-hidden'
      useApp.setState({
        timelines: {
          [agentId]: {
            items: [],
            hasOlder: false,
            endCursor: { epoch: 'e1', seq: 0 },
            loading: false,
            loadingOlder: false,
          },
        },
      })

      bufferStreamItem(agentId, { kind: 'assistant', text: 'one' }, { epoch: 'e1', seq: 1 })
      scheduleStreamFlush()
      expect(requestRaf).toHaveBeenCalledTimes(1)
      expect(useApp.getState().timelines[agentId].items).toHaveLength(0)

      const firstCb = [...frames.values()][0]
      frames.clear()
      firstCb(16)
      expect(useApp.getState().timelines[agentId].items).toEqual([{ kind: 'assistant', text: 'one', at: undefined }])

      bufferStreamItem(agentId, { kind: 'assistant', text: ' two' }, { epoch: 'e1', seq: 2 })
      scheduleStreamFlush()
      expect(requestRaf).toHaveBeenCalledTimes(2)

      hidden = true
      for (const fn of listeners) fn()
      expect(cancelRaf).toHaveBeenCalledTimes(1)
      expect(useApp.getState().timelines[agentId].items).toEqual([
        { kind: 'assistant', text: 'one two', at: undefined },
      ])

      bufferStreamItem(agentId, { kind: 'assistant', text: ' three' }, { epoch: 'e1', seq: 3 })
      scheduleStreamFlush()
      expect(requestRaf).toHaveBeenCalledTimes(2)
      vi.advanceTimersByTime(50)
      expect(requestRaf).toHaveBeenCalledTimes(2)
      expect(useApp.getState().timelines[agentId].items).toEqual([
        { kind: 'assistant', text: 'one two three', at: undefined },
      ])
    } finally {
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc })
      Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: prevRaf })
      Object.defineProperty(globalThis, 'cancelAnimationFrame', { configurable: true, value: prevCancelRaf })
    }
  })

  it('marks gap when buffered sequence numbers skip', () => {
    const agentId = 'stream-gap'
    useApp.setState({
      timelines: {
        [agentId]: {
          items: [],
          hasOlder: false,
          endCursor: { epoch: 'e1', seq: 1 },
          loading: false,
          loadingOlder: false,
        },
      },
    })
    expect(bufferStreamItem(agentId, { kind: 'reasoning', text: 'think ' }, { epoch: 'e1', seq: 4 })).toBe(true)
    expect(bufferStreamItem(agentId, { kind: 'reasoning', text: 'more' }, { epoch: 'e1', seq: 5 })).toBe(true)
    flushPendingStreams(agentId)
    const tl = useApp.getState().timelines[agentId]
    expect(tl.items).toEqual([{ kind: 'reasoning', text: 'think more' }])
    expect(tl.endCursor).toEqual({ epoch: 'e1', seq: 5 })
    expect(tl.gap).toBe(true)
  })

  it('prunes agents, timelines, drafts, and pending streams when removeAgent is called', () => {
    const a1 = mkAgent('a1')
    upsertAgent(a1)
    setDraft('a1', 'unsent text')
    setDraft('other', 'keep me')
    useApp.setState((s) => ({ timelines: { ...s.timelines, a1: mkTimeline() } }))
    bufferStreamItem('a1', { kind: 'assistant', text: 'buffered' }, { epoch: 'e1', seq: 1 })

    removeAgent('a1')
    flushPendingStreams()

    expect(useApp.getState().agents.a1).toBeUndefined()
    expect(useApp.getState().timelines.a1).toBeUndefined()
    expect(useApp.getState().drafts.a1).toBeUndefined()
    expect(useApp.getState().drafts.other).toBe('keep me')
  })
})
