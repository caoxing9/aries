import { describe, expect, it } from 'vitest'
import {
  alertsBetween,
  globalAttentionCount,
  globalAttentionSummary,
  notificationText,
  placeName,
  waitingCount,
} from './attention'
import { type Agent, groupWorkersByPhase, isWorkerActionableForApply, type Permission, type Workspace } from './model'

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1',
  workspaceId: 'w1',
  title: 'Fix the tests',
  provider: 'claude',
  cwd: '/p',
  modes: [],
  createdAt: '',
  updatedAt: '',
  status: 'idle',
  requiresAttention: false,
  archived: false,
  pinned: false,
  pending: [],
  lastUserMessageAt: '',
  ...over,
})

const permission = (over: Partial<Permission> = {}): Permission => ({
  id: 'p1',
  kind: 'tool',
  title: 'Bash',
  description: 'rm -rf build',
  actions: [],
  ...over,
})

describe('alertsBetween', () => {
  it('says nothing of agents seen for the first time', () => {
    expect(alertsBetween({}, { a1: agent({ status: 'running' }) })).toEqual([])
  })

  it('finds a turn that finished or failed', () => {
    const running = agent({ status: 'running' })
    expect(alertsBetween({ a1: running }, { a1: agent({ status: 'idle' }) })).toMatchObject([{ kind: 'finished' }])
    expect(alertsBetween({ a1: running }, { a1: agent({ status: 'error' }) })).toMatchObject([{ kind: 'failed' }])
    // Still running, or idle to idle: nothing.
    expect(alertsBetween({ a1: running }, { a1: agent({ status: 'running' }) })).toEqual([])
    expect(alertsBetween({ a1: agent() }, { a1: agent({ title: 'Renamed' }) })).toEqual([])
  })

  it('finds a new request, once', () => {
    const asked = agent({ status: 'running', pending: [permission()] })
    expect(alertsBetween({ a1: agent({ status: 'running' }) }, { a1: asked })).toMatchObject([
      { kind: 'needs-you', permission: { id: 'p1' } },
    ])
    expect(alertsBetween({ a1: asked }, { a1: { ...asked } })).toEqual([])
    // A second request while the first waits.
    const twice = agent({ status: 'running', pending: [permission(), permission({ id: 'p2', kind: 'question' })] })
    expect(alertsBetween({ a1: asked }, { a1: twice })).toMatchObject([{ kind: 'needs-you', permission: { id: 'p2' } }])
  })

  it('leaves sub-agents and archived agents to their parent', () => {
    const before = { a1: agent({ status: 'running', parentId: 'a0' }), a2: agent({ id: 'a2', status: 'running' }) }
    const after = {
      a1: agent({ status: 'idle', parentId: 'a0' }),
      a2: agent({ id: 'a2', status: 'idle', archived: true }),
    }
    expect(alertsBetween(before, after)).toEqual([])
  })
})

describe('notificationText', () => {
  it('words each kind', () => {
    const a = agent()
    expect(notificationText({ kind: 'finished', agent: a }, 'aries')).toEqual({
      title: 'Fix the tests',
      body: 'Finished · aries',
    })
    expect(notificationText({ kind: 'needs-you', agent: a, permission: permission({ kind: 'question' }) }).body).toBe(
      'Has a question for you',
    )
    expect(notificationText({ kind: 'needs-you', agent: a, permission: permission() }).body).toBe(
      'Needs your permission\nBash: rm -rf build',
    )
  })
})

describe('waitingCount', () => {
  it('counts the agents waiting for an answer', () => {
    expect(
      waitingCount({
        a1: agent({ pending: [permission()] }),
        a2: agent({ id: 'a2' }),
        a3: agent({ id: 'a3', pending: [permission()], archived: true }),
      }),
    ).toBe(1)
  })
})

describe('placeName', () => {
  const ws = (over: Partial<Workspace>): Workspace => ({
    id: 'w1',
    projectId: 'p1',
    projectName: 'sophon',
    projectRoot: '/x/aries',
    name: 'manish erp',
    directory: '/x/aries',
    kind: 'directory',
    status: '',
    additions: 0,
    deletions: 0,
    activityAt: '',
    pinned: false,
    archiving: false,
    scripts: [],
    ...over,
  })
  const projects = { p1: { id: 'p1', name: 'aries', rootPath: '/x/aries', kind: 'git' } }

  it('names the project as it is now, not the copy the workspace was made with', () => {
    expect(placeName(ws({}), projects)).toBe('aries')
    expect(placeName(ws({}), {})).toBe('sophon')
    expect(placeName(ws({ projectName: '' }), {})).toBe('aries')
  })

  it("adds a worktree's branch", () => {
    expect(placeName(ws({ kind: 'worktree', branch: 'feat' }), projects)).toBe('aries / feat')
  })
})

describe('globalAttentionSummary', () => {
  it('aggregates decisions, problems, worktree diffs, isolated-dir artifacts, unread worker outputs, and done chats', () => {
    const parent = agent({
      id: 'p1',
      collaborationStopped: true,
      updatedAt: '2026-12-04T01:00:00Z',
    })
    const breakerParent = agent({
      id: 'p2',
      consecutiveWorkerFailures: 3,
      updatedAt: '2026-12-04T02:00:00Z',
    })
    const waitingWorker = agent({
      id: 'w-ask',
      parentId: 'p1',
      status: 'running',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', isolation: 'worktree' },
      pending: [permission({ id: 'perm-1', kind: 'question', title: 'Question' })],
    })
    const worktreeDeletionsOnly = agent({
      id: 'w-del',
      parentId: 'p1',
      status: 'idle',
      updatedAt: '2026-12-04T01:10:00Z',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        isolation: 'worktree',
        diffStat: { additions: 0, deletions: 8, files: ['dead.ts'] },
      },
    })
    const isoArtifacts = agent({
      id: 'w-iso',
      parentId: 'p1',
      status: 'idle',
      updatedAt: '2026-12-04T01:20:00Z',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        isolation: 'isolated-dir',
        runDir: '/boards/p1/runs/w-iso',
        artifacts: [{ relativePath: 'report.md', sizeBytes: 512, modifiedAt: '2026-12-04T01:20:00Z' }],
      },
    })
    const unreadNonNotifying = agent({
      id: 'w-pause',
      parentId: 'p1',
      status: 'idle',
      requiresAttention: true,
      attentionReason: 'finished',
      updatedAt: '2026-12-04T01:30:00Z',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        isolation: 'shared-readonly',
        notifyParent: false,
      },
    })
    const notifyingCompletedNoArtifacts = agent({
      id: 'w-notify-done',
      parentId: 'p1',
      status: 'idle',
      requiresAttention: true,
      attentionReason: 'finished',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        isolation: 'shared-readonly',
        notifyParent: true,
      },
    })
    const appliedWorker = agent({
      id: 'w-applied',
      parentId: 'p1',
      status: 'idle',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        isolation: 'worktree',
        appliedAt: '2026-12-04T01:40:00Z',
        diffStat: { additions: 10, deletions: 0, files: ['ok.ts'] },
      },
    })
    const doneTop = agent({
      id: 'top-done',
      status: 'idle',
      requiresAttention: true,
      attentionReason: 'finished',
      updatedAt: '2026-12-04T01:50:00Z',
    })
    const archived = agent({
      id: 'arch',
      archived: true,
      requiresAttention: true,
      pending: [permission({ id: 'perm-arch' })],
    })

    const map = {
      p1: parent,
      p2: breakerParent,
      'w-ask': waitingWorker,
      'w-del': worktreeDeletionsOnly,
      'w-iso': isoArtifacts,
      'w-pause': unreadNonNotifying,
      'w-notify-done': notifyingCompletedNoArtifacts,
      'w-applied': appliedWorker,
      'top-done': doneTop,
      arch: archived,
    }
    const summary = globalAttentionSummary(map)
    expect(summary.decisions.map((d) => `${d.agent.id}:${d.permission.id}:${d.parent?.id}`)).toEqual([
      'w-ask:perm-1:p1',
    ])
    expect(summary.problems.map((a) => a.id)).toEqual(['p2', 'p1'])
    expect(summary.readyWorkers.map((a) => a.id)).toEqual(['w-pause', 'w-iso', 'w-del'])
    expect(summary.doneConversations.map((a) => a.id)).toEqual(['top-done'])
    expect(summary.total).toBe(7)
    expect(globalAttentionCount(map)).toBe(7)
  })

  it('excludes agent-managed and settled worktrees from human readyWorkers while surfacing interrupted workers', () => {
    const parent = agent({ id: 'p-main', status: 'idle' })
    const agentManagedWt = agent({
      id: 'w-agent-wt',
      parentId: 'p-main',
      status: 'idle',
      lineage: {
        parentAgentId: 'p-main',
        visibility: 'supervised',
        isolation: 'worktree',
        managedBy: 'agent',
        wakeGroupId: 'stage-1',
        diffStat: { additions: 120, deletions: 10, files: ['a.ts'] },
      },
    })
    const settledMergedWt = agent({
      id: 'w-merged',
      parentId: 'p-main',
      status: 'idle',
      lineage: {
        parentAgentId: 'p-main',
        visibility: 'supervised',
        isolation: 'worktree',
        managedBy: 'user',
        settledAt: '2026-12-05T05:00:00Z',
        settledReason: 'merged',
        diffStat: { additions: 50, deletions: 2, files: ['b.ts'] },
      },
    })
    const userUnmergedWt = agent({
      id: 'w-user-wt',
      parentId: 'p-main',
      status: 'idle',
      lineage: {
        parentAgentId: 'p-main',
        visibility: 'supervised',
        isolation: 'worktree',
        managedBy: 'user',
        diffStat: { additions: 30, deletions: 5, files: ['c.ts'] },
      },
    })
    const interruptedRev = agent({
      id: 'w-int',
      parentId: 'p-main',
      status: 'idle',
      requiresAttention: true,
      attentionReason: 'interrupted',
      lineage: {
        parentAgentId: 'p-main',
        visibility: 'supervised',
        role: 'reviewer',
        managedBy: 'agent',
        outcome: 'interrupted',
        interruptedReason: 'permission check failed',
      },
    })

    expect(isWorkerActionableForApply(agentManagedWt, parent)).toBe(false)
    expect(isWorkerActionableForApply(settledMergedWt, parent)).toBe(false)
    expect(isWorkerActionableForApply(userUnmergedWt, parent)).toBe(true)

    const summary = globalAttentionSummary({
      'p-main': parent,
      'w-agent-wt': agentManagedWt,
      'w-merged': settledMergedWt,
      'w-user-wt': userUnmergedWt,
      'w-int': interruptedRev,
    })
    expect(summary.readyWorkers.map((w) => w.id)).toEqual(['w-user-wt'])
    expect(summary.problems.map((w) => w.id)).toEqual(['w-int'])

    const phases = groupWorkersByPhase([agentManagedWt, userUnmergedWt])
    expect(phases.map((p) => p.wakeGroupId ?? p.id)).toEqual(['stage-1', 'w:w-user-wt'])
  })
})
