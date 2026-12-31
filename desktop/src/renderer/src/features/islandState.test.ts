import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@aries/core/model'
import type { IslandRow } from '../../../shared/island'
import { createIslandPushScheduler } from './island'
import { heardRows, islandSound, islandStateOf } from './islandState'

const agent = (id: string, over: Partial<Agent>): Agent => ({
  id,
  title: id,
  provider: 'claude',
  cwd: '/',
  modes: [],
  createdAt: '2026-12-04T00:00:00Z',
  updatedAt: '2026-12-04T00:00:00Z',
  status: 'idle',
  requiresAttention: false,
  archived: false,
  pinned: false,
  pending: [],
  lastUserMessageAt: '2026-12-04T00:00:00Z',
  ...over,
})

describe('the island', () => {
  it('shows what waits first, then what runs, then what ended unread; not what is idle and read', () => {
    const state = islandStateOf(
      {
        done: agent('done', { requiresAttention: true, updatedAt: '2026-12-04T01:00:00Z' }),
        idle: agent('idle', {}),
        run: agent('run', { status: 'running' }),
        wait: agent('wait', {
          status: 'running',
          pending: [{ id: 'p1', kind: 'tool', title: 'Bash', description: 'npm test', actions: [] }],
        }),
        archived: agent('archived', { status: 'running', archived: true }),
      },
      [],
      false,
    )
    expect(state.rows.map((r) => [r.id, r.stage])).toEqual([
      ['wait', 'waiting'],
      ['run', 'running'],
      ['done', 'done'],
    ])
    expect(state.rows[0]).toMatchObject({ permissionId: 'p1', detail: 'npm test' })
    expect([state.waiting, state.running, state.failed, state.done]).toEqual([1, 1, 0, 1])
  })

  it('counts a conversation that failed as failed, not as done', () => {
    const failed = agent('failed', { status: 'error', requiresAttention: true, attentionReason: 'error' })
    const alone = islandStateOf({ failed }, [], true)
    expect(alone.rows.map((r) => r.stage)).toEqual(['failed'])
    expect([alone.failed, alone.done]).toEqual([1, 0])

    const beside = islandStateOf({ failed, done: agent('done', { requiresAttention: true }) }, [], true)
    expect(beside.rows.map((r) => r.stage)).toEqual(['failed', 'done'])
    expect([beside.failed, beside.done]).toEqual([1, 1])
  })

  it('shows a conversation waiting for the usage limit to lift as waiting for it, not as failed, read or not', () => {
    const stopped = { status: 'error', attentionReason: 'error', lastError: "You've hit your 5-hour limit" } as const
    const limited = agent('limited', { ...stopped, requiresAttention: true, continueAt: '2026-12-04T07:00:15Z' })
    const read = agent('read', { ...stopped, continueAt: '2026-12-04T08:00:15Z' })
    const failed = agent('failed', { ...stopped, requiresAttention: true })
    const done = agent('done', { requiresAttention: true })
    const state = islandStateOf({ limited, read, failed, done }, [], false)
    expect(state.rows.map((r) => [r.id, r.stage])).toEqual([
      ['failed', 'failed'],
      ['read', 'limited'],
      ['limited', 'limited'],
      ['done', 'done'],
    ])
    expect(state.rows[2].detail).toMatch(/^Continues by itself at .*\d\d:\d\d$/)
    expect([state.failed, state.limited, state.done]).toEqual([1, 2, 1])
    const running = islandStateOf({ limited: { ...limited, status: 'running', continueAt: undefined } }, [], false)
    expect(islandSound(running.rows, islandStateOf({ limited }, [], false).rows)).toBeNull()
  })

  it('says what a conversation failed of, never the mark the service keeps for it', () => {
    const failed = (over: Partial<Agent>) =>
      islandStateOf(
        { a: agent('a', { status: 'error', requiresAttention: true, attentionReason: 'error', ...over }) },
        [],
        false,
      ).rows[0]
    expect(failed({ lastError: "You've hit your session limit · resets 3pm" })).toMatchObject({
      stage: 'failed',
      detail: "You've hit your session limit · resets 3pm",
    })
    expect(failed({}).detail).toBe('')
    expect(failed({ status: 'idle', consecutiveWorkerFailures: 3 }).detail).toBe(
      'Worker circuit breaker paused automatic wakeups after repeated failures',
    )
    expect(failed({ status: 'idle', consecutiveWorkerFailures: 3, workerFailureLimit: 5 })).toMatchObject({
      stage: 'done',
      detail: '',
    })
    expect(failed({ status: 'idle', consecutiveWorkerFailures: 5, workerFailureLimit: 5 })).toMatchObject({
      stage: 'failed',
      detail: 'Worker circuit breaker paused automatic wakeups after repeated failures',
    })
    expect(failed({ status: 'idle', consecutiveWorkerFailures: 1, workerFailureLimit: 1 })).toMatchObject({
      stage: 'failed',
      detail: 'Worker circuit breaker paused automatic wakeups after repeated failures',
    })
  })

  it('leaves a question to be answered in the conversation', () => {
    const state = islandStateOf(
      { q: agent('q', { pending: [{ id: 'p', kind: 'question', title: 'Which?', description: '', actions: [] }] }) },
      [],
      true,
    )
    expect(state.rows[0]).toMatchObject({ stage: 'question', detail: 'Which?' })
    expect(state.rows[0].permissionId).toBeUndefined()
  })

  it('aligns orchestration semantics with mobile Live Activity: surfaces worker approvals, keeps waiting parents running, and surfaces breaker trips', () => {
    const state = islandStateOf(
      {
        parent: agent('parent', { status: 'idle', waitingOnWorkers: 1 }),
        notifyingWorker: agent('notifyingWorker', {
          parentId: 'parent',
          status: 'running',
          lineage: {
            parentAgentId: 'parent',
            role: 'worker',
            visibility: 'supervised',
            notifyParent: true,
            label: 'Build',
          },
        }),
        blockedWorker: agent('blockedWorker', {
          parentId: 'parent',
          status: 'running',
          lineage: {
            parentAgentId: 'parent',
            role: 'worker',
            visibility: 'supervised',
            notifyParent: true,
            label: 'Migrate',
          },
          pending: [{ id: 'p-w1', kind: 'tool', title: 'Bash', description: 'rm -rf dist', actions: [] }],
        }),
        reviewWorker: agent('reviewWorker', {
          parentId: 'parent',
          status: 'idle',
          requiresAttention: true,
          lineage: {
            parentAgentId: 'parent',
            role: 'reviewer',
            visibility: 'supervised',
            notifyParent: false,
            label: 'Code Review',
          },
        }),
        trippedParent: agent('trippedParent', {
          status: 'idle',
          requiresAttention: true,
          consecutiveWorkerFailures: 3,
        }),
      },
      [],
      false,
    )
    expect(state.rows.map((r) => [r.id, r.stage, r.title])).toEqual([
      ['blockedWorker', 'waiting', 'Migrate'],
      ['parent', 'running', 'parent'],
      ['trippedParent', 'failed', 'trippedParent'],
      ['reviewWorker', 'done', 'Code Review'],
    ])
    expect(state.rows[0]).toMatchObject({ permissionId: 'p-w1', detail: 'rm -rf dist' })
    expect(state.rows.find((r) => r.id === 'notifyingWorker')).toBeUndefined()
  })

  it('respects non-notifying worker boundaries while keeping uninterrupted notifying chains running', () => {
    const state = islandStateOf(
      {
        doneRoot: agent('doneRoot', { status: 'idle', requiresAttention: true }),
        nonNotifyingA: agent('nonNotifyingA', {
          parentId: 'doneRoot',
          status: 'idle',
          lineage: { parentAgentId: 'doneRoot', role: 'reviewer', visibility: 'supervised', notifyParent: false },
        }),
        grandchildB: agent('grandchildB', {
          parentId: 'nonNotifyingA',
          status: 'running',
          lineage: { parentAgentId: 'nonNotifyingA', role: 'worker', visibility: 'supervised', notifyParent: true },
        }),
        waitingRoot: agent('waitingRoot', { status: 'idle' }),
        notifyingA: agent('notifyingA', {
          parentId: 'waitingRoot',
          status: 'idle',
          lineage: { parentAgentId: 'waitingRoot', role: 'worker', visibility: 'supervised', notifyParent: true },
        }),
        notifyingB: agent('notifyingB', {
          parentId: 'notifyingA',
          status: 'running',
          lineage: { parentAgentId: 'notifyingA', role: 'worker', visibility: 'supervised', notifyParent: true },
        }),
      },
      [],
      false,
    )
    expect(state.rows.map((r) => [r.id, r.stage])).toEqual([
      ['waitingRoot', 'running'],
      ['doneRoot', 'done'],
    ])
  })

  it('handles cycles, handoffs, dual parent pointers, and large idle graphs in linear time', () => {
    const agents: Record<string, Agent> = {}
    for (let i = 0; i < 500; i++) {
      agents[`idle-${i}`] = agent(`idle-${i}`, { status: 'idle' })
    }
    agents.cycleA = agent('cycleA', {
      parentId: 'cycleB',
      status: 'idle',
      lineage: { parentAgentId: 'cycleB', role: 'worker', visibility: 'supervised', notifyParent: true },
    })
    agents.cycleB = agent('cycleB', {
      parentId: 'cycleA',
      status: 'idle',
      lineage: { parentAgentId: 'cycleA', role: 'worker', visibility: 'supervised', notifyParent: true },
    })
    agents.handoffParent = agent('handoffParent', { status: 'idle', requiresAttention: true })
    agents.handoffChild = agent('handoffChild', {
      parentId: 'handoffParent',
      status: 'running',
      lineage: { parentAgentId: 'handoffParent', role: 'handoff', visibility: 'supervised', notifyParent: true },
    })
    agents.parentA = agent('parentA', { status: 'idle' })
    agents.lineageRoot = agent('lineageRoot', { status: 'idle' })
    agents.lineageWorker = agent('lineageWorker', {
      parentId: 'parentA',
      status: 'running',
      lineage: { parentAgentId: 'lineageRoot', role: 'worker', visibility: 'supervised', notifyParent: true },
    })

    const start = performance.now()
    const state = islandStateOf(agents, [], false)
    const elapsed = performance.now() - start

    expect(elapsed).toBeLessThan(100)
    expect(state.rows.map((r) => [r.id, r.stage])).toEqual([
      ['parentA', 'running'],
      ['lineageRoot', 'running'],
      ['handoffParent', 'done'],
    ])
  })
})

describe('what the island sounds', () => {
  const row = (id: string, stage: IslandRow['stage']): IslandRow => ({
    id,
    title: id,
    stage,
    provider: 'claude',
    detail: '',
    at: 0,
  })

  it('is silent for the first rows heard', () => {
    expect(islandSound(null, [row('a', 'waiting')])).toBeNull()
  })

  it('calls for an approval or a question before all', () => {
    expect(islandSound([row('a', 'running'), row('b', 'running')], [row('b', 'done'), row('a', 'waiting')])).toBe(
      'attention',
    )
    expect(islandSound([], [row('q', 'question')])).toBe('attention')
  })

  it('tells a turn that ended, a failure over a finish', () => {
    expect(islandSound([row('a', 'running')], [row('a', 'done')])).toBe('done')
    expect(islandSound([row('a', 'running'), row('b', 'running')], [row('a', 'done'), row('b', 'failed')])).toBe(
      'failed',
    )
  })

  it('is silent for a muted conversation, unless it asks or failed', () => {
    const agents = { a: agent('a', { muted: true }), w: agent('w', { parentId: 'a' }) }
    const heard = (after: IslandRow) => islandSound([row(after.id, 'running')], heardRows([after], agents))
    expect(heard(row('a', 'done'))).toBeNull()
    expect(heard(row('a', 'failed'))).toBe('failed')
    expect(heard(row('w', 'done'))).toBeNull()
    expect(heard(row('a', 'waiting'))).toBe('attention')
    expect(heard(row('a', 'question'))).toBe('attention')
  })

  it('is silent when nothing changed, or one is only read', () => {
    expect(islandSound([row('a', 'running')], [row('a', 'running')])).toBeNull()
    expect(islandSound([row('a', 'done')], [])).toBeNull()
    expect(islandSound([], [row('a', 'done')])).toBeNull()
  })
})

describe('createIslandPushScheduler', () => {
  it('cancels pending rAF and flushes immediately when document hides, then pushes via microtask while hidden', async () => {
    const listeners = new Set<() => void>()
    let hidden = false
    const doc = {
      get hidden() {
        return hidden
      },
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    } as unknown as Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>
    const frames = new Map<number, FrameRequestCallback>()
    let nextId = 1
    const raf = vi.fn((cb: FrameRequestCallback) => {
      const id = nextId++
      frames.set(id, cb)
      return id
    })
    const cancelRaf = vi.fn((id: number) => {
      frames.delete(id)
    })
    const run = vi.fn()
    const scheduler = createIslandPushScheduler(run, doc, raf, cancelRaf)

    try {
      scheduler.schedule()
      scheduler.schedule()
      expect(raf).toHaveBeenCalledTimes(1)
      expect(run).not.toHaveBeenCalled()

      const staleCb = [...frames.values()][0]
      hidden = true
      for (const fn of listeners) fn()

      expect(cancelRaf).toHaveBeenCalledTimes(1)
      expect(run).toHaveBeenCalledTimes(1)

      staleCb?.(0)
      expect(run).toHaveBeenCalledTimes(1)

      scheduler.schedule()
      expect(raf).toHaveBeenCalledTimes(1)
      await Promise.resolve()
      expect(run).toHaveBeenCalledTimes(2)
    } finally {
      scheduler.dispose()
    }
  })
})
