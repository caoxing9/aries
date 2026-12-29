import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Project } from '@aries/core/model'
import {
  bufferStreamItem,
  flushPendingStreams,
  removeAgent,
  scheduleStreamFlush,
  session,
  setDraft,
  setPinnedWatchAgent,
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
const mkProject = (id: string): Project => ({
  id,
  name: id,
  rootPath: `/repo/${id}`,
  kind: 'git',
})

describe('desktop app store composition and rafVisibilityScheduler', () => {
  beforeEach(() => {
    setPinnedWatchAgent(null)
    session.resetState()
    useApp.setState({ view: { kind: 'home' }, drafting: null, drafts: {}, returnTo: null })
  })

  afterEach(() => {
    setPinnedWatchAgent(null)
    flushPendingStreams()
    vi.useRealTimers()
    vi.restoreAllMocks()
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
        hasFocus: () => !hidden,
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

  it('shares one useApp store with session, preserves UI slice on resetState, and protects pinned workers from eviction', () => {
    setDraft('keep', 'draft text')
    useApp.setState({ view: { kind: 'page', page: 'settings' } })
    session.upsertProject(mkProject('p1'))
    expect(useApp.getState().projects.p1?.name).toBe('p1')
    expect(session.store.getState()).toBe(useApp.getState())

    session.resetState({ projects: { p2: mkProject('p2') } })
    expect(useApp.getState().projects.p1).toBeUndefined()
    expect(useApp.getState().projects.p2?.id).toBe('p2')
    expect(useApp.getState().view).toEqual({ kind: 'page', page: 'settings' })
    expect(useApp.getState().drafts.keep).toBe('draft text')

    const worker = {
      ...mkAgent('w1'),
      parentId: 'p1',
      lineage: { parentAgentId: 'p1', role: 'worker' as const, visibility: 'supervised' as const },
    }
    upsertAgent(worker)
    useApp.setState((s) => ({ timelines: { ...s.timelines, w1: mkTimeline() } }))
    setPinnedWatchAgent('w1')
    upsertAgent({ ...worker, archived: true })
    expect(useApp.getState().timelines.w1).toBeDefined()

    setPinnedWatchAgent(null)
    upsertAgent({ ...worker, archived: true })
    expect(useApp.getState().timelines.w1).toBeUndefined()
  })
})
