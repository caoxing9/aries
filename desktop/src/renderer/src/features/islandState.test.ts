import { describe, expect, it } from 'vitest'
import type { Agent } from '@aries/core/model'
import type { IslandRow } from '../../../shared/island'
import { islandSound, islandStateOf } from './islandState'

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
    expect([state.waiting, state.running, state.done]).toEqual([1, 1, 1])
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

  it('is silent when nothing changed, or one is only read', () => {
    expect(islandSound([row('a', 'running')], [row('a', 'running')])).toBeNull()
    expect(islandSound([row('a', 'done')], [])).toBeNull()
    // Done without having been seen running (a reconnect, one that was not shown): not heard.
    expect(islandSound([], [row('a', 'done')])).toBeNull()
  })
})
