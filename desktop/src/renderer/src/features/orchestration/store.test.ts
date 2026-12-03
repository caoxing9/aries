import { describe, expect, it } from 'vitest'
import type { Agent } from '@aries/core/model'
import { globalAttentionSummary } from './store'

const makeAgent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1',
  workspaceId: 'w1',
  title: 'Main task',
  provider: 'claude',
  cwd: '/repo',
  modes: [],
  createdAt: '2026-12-03T00:00:00Z',
  updatedAt: '2026-12-03T00:00:00Z',
  status: 'idle',
  requiresAttention: false,
  archived: false,
  pinned: false,
  pending: [],
  lastUserMessageAt: '',
  ...over,
})

describe('globalAttentionSummary', () => {
  it('aggregates decisions, paused/failed problems, ready worktree workers, and finished chats', () => {
    const parent = makeAgent({
      id: 'p1',
      collaborationStopped: true,
      updatedAt: '2026-12-03T01:00:00Z',
    })
    const waitingWorker = makeAgent({
      id: 'w-ask',
      parentId: 'p1',
      provider: 'codex',
      status: 'running',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', isolation: 'worktree' },
      pending: [{ id: 'perm-1', kind: 'tool', title: 'Run test', description: '', actions: [] }],
    })
    const readyWorker = makeAgent({
      id: 'w-done',
      parentId: 'p1',
      provider: 'codex',
      status: 'idle',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        isolation: 'worktree',
        diffStat: { additions: 14, deletions: 2, files: ['src/foo.ts'] },
      },
    })
    const appliedWorker = makeAgent({
      id: 'w-applied',
      parentId: 'p1',
      provider: 'codex',
      status: 'idle',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        isolation: 'worktree',
        appliedAt: '2026-12-03T02:00:00Z',
        diffStat: { additions: 5, deletions: 0, files: ['src/bar.ts'] },
      },
    })
    const finishedTop = makeAgent({
      id: 'top-done',
      status: 'idle',
      requiresAttention: true,
    })
    const archived = makeAgent({
      id: 'arch',
      archived: true,
      pending: [{ id: 'perm-old', kind: 'tool', title: 'Old', description: '', actions: [] }],
    })

    const summary = globalAttentionSummary({
      p1: parent,
      'w-ask': waitingWorker,
      'w-done': readyWorker,
      'w-applied': appliedWorker,
      'top-done': finishedTop,
      arch: archived,
    })

    expect(summary.decisions).toHaveLength(1)
    expect(summary.decisions[0].agent.id).toBe('w-ask')
    expect(summary.decisions[0].parent?.id).toBe('p1')
    expect(summary.problems.map((a) => a.id)).toEqual(['p1'])
    expect(summary.readyWorkers.map((a) => a.id)).toEqual(['w-done'])
    expect(summary.doneConversations.map((a) => a.id)).toEqual(['top-done'])
  })
})
