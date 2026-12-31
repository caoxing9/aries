import { afterEach, describe, expect, it } from 'vitest'
import {
  alertsBetween,
  globalAttentionCount,
  globalAttentionSummary,
  isCollaborationPaused,
  notificationText,
  placeName,
  waitingCount,
} from './attention'
import { setZh } from './i18n'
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
    const waits = agent({ status: 'error', continueAt: '2026-12-17T07:00:00Z' })
    expect(alertsBetween({ a1: running }, { a1: waits })).toMatchObject([{ kind: 'limited' }])
    expect(alertsBetween({ a1: running }, { a1: agent({ status: 'running' }) })).toEqual([])
    expect(alertsBetween({ a1: agent() }, { a1: agent({ title: 'Renamed' }) })).toEqual([])
  })

  it('says of a muted conversation only what it asks and its failures', () => {
    const was = { a1: agent({ status: 'running', muted: true }) }
    expect(alertsBetween(was, { a1: agent({ muted: true }) })).toEqual([])
    expect(alertsBetween(was, { a1: agent({ muted: true, status: 'error' }) })).toMatchObject([{ kind: 'failed' }])
    const waits = agent({ muted: true, status: 'error', continueAt: '2026-12-17T07:00:00Z' })
    expect(alertsBetween(was, { a1: waits })).toEqual([])
    const asks = (kind: Permission['kind']) =>
      alertsBetween(was, { a1: agent({ muted: true, status: 'running', pending: [permission({ kind })] }) })
    expect(asks('tool')).toMatchObject([{ kind: 'needs-you' }])
    expect(asks('question')).toMatchObject([{ kind: 'needs-you' }])
  })

  it('finds a new request, once', () => {
    const asked = agent({ status: 'running', pending: [permission()] })
    expect(alertsBetween({ a1: agent({ status: 'running' }) }, { a1: asked })).toMatchObject([
      { kind: 'needs-you', permission: { id: 'p1' } },
    ])
    expect(alertsBetween({ a1: asked }, { a1: { ...asked } })).toEqual([])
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

  it('suppresses premature finished alerts while waiting on workers and fires once waiting ends', () => {
    const running = agent({ status: 'running' })
    const waitingTwo = agent({ status: 'idle', waitingOnWorkers: 2 })
    const waitingOne = agent({ status: 'idle', waitingOnWorkers: 1 })
    const waitingPhase = agent({ status: 'idle', execution: { phase: 'waiting' } })
    const waking = agent({ status: 'running', waitingOnWorkers: 0 })
    const done = agent({ status: 'idle', waitingOnWorkers: 0 })

    expect(alertsBetween({ a1: running }, { a1: waitingTwo })).toEqual([])
    expect(alertsBetween({ a1: running }, { a1: waitingPhase })).toEqual([])
    expect(alertsBetween({ a1: waitingTwo }, { a1: waitingOne })).toEqual([])
    expect(alertsBetween({ a1: waitingTwo }, { a1: waking })).toEqual([])
    expect(alertsBetween({ a1: waking }, { a1: done })).toMatchObject([{ kind: 'finished' }])
    expect(alertsBetween({ a1: waitingOne }, { a1: done })).toMatchObject([{ kind: 'finished' }])
    expect(alertsBetween({ a1: waitingPhase }, { a1: { ...done, execution: { phase: 'completed' } } })).toMatchObject([
      { kind: 'finished' },
    ])
    expect(alertsBetween({ a1: waitingOne }, { a1: agent({ status: 'error' }) })).toMatchObject([{ kind: 'failed' }])
    expect(
      alertsBetween({ a1: waitingOne }, { a1: agent({ status: 'error', continueAt: '2026-12-26T12:00:00Z' }) }),
    ).toMatchObject([{ kind: 'limited' }])
    expect(alertsBetween({ a1: { ...waitingOne, muted: true } }, { a1: { ...done, muted: true } })).toEqual([])
  })
})

describe('notificationText', () => {
  afterEach(() => setZh(false))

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
    expect(notificationText({ kind: 'failed', agent: a }, 'aries').body).toBe('Stopped with an error · aries')
  })

  it('says when one the usage limit stopped goes on', () => {
    const at = new Date()
    at.setHours(15, 0, 0, 0)
    const waits = agent({ status: 'error', continueAt: at.toISOString() })
    expect(notificationText({ kind: 'limited', agent: waits }, 'aries').body).toMatch(
      /^Usage limit · aries\nContinues by itself at (\w+ \d+, )?15:00$/,
    )
    setZh(true)
    expect(notificationText({ kind: 'limited', agent: waits }, 'aries').body).toMatch(
      /^用量限制 · aries\n(\d+月\d+日 )?15:00 自动继续$/,
    )
    expect(notificationText({ kind: 'failed', agent: waits }).body).toBe('执行失败')
    expect(
      notificationText({ kind: 'needs-you', agent: waits, permission: permission({ kind: 'question' }) }).body,
    ).toBe('需要你回答')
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
      workerState: {
        deliverable: { kind: 'worktree', owner: 'user', actionable: true },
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
      workerState: {
        deliverable: { kind: 'artifacts', owner: 'user', actionable: true },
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
      workerState: {
        deliverable: { kind: 'worktree', owner: 'user', actionable: false },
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
    expect(summary.readyWorkers.map((a) => a.id)).toEqual(['w-iso', 'w-del'])
    expect(summary.total).toBe(5)
    expect(globalAttentionCount(map)).toBe(5)
  })

  it('leaves out a turn the usage limit stopped, which goes on by itself', () => {
    const failed = agent({ id: 'f', status: 'error', requiresAttention: true, attentionReason: 'error' })
    const waits = { ...failed, id: 'l', continueAt: '2026-12-17T07:00:00Z' }
    const summary = globalAttentionSummary({ f: failed, l: waits })
    expect(summary.problems.map((a) => a.id)).toEqual(['f'])
    expect(summary.total).toBe(1)
  })

  it('excludes agent-owned and settled worktrees from human readyWorkers while surfacing user-owned actionable deliverables and interrupted workers', () => {
    const idleParent = agent({ id: 'p-main', status: 'idle' })
    const agentOwnedBlocked = agent({
      id: 'w-agent-blocked',
      parentId: 'p-main',
      status: 'idle',
      lineage: {
        parentAgentId: 'p-main',
        visibility: 'supervised',
        isolation: 'worktree',
        managedBy: 'agent',
        notifyParent: true,
        wakeGroupId: 'stage-1',
        diffStat: { additions: 120, deletions: 10, files: ['a.ts'] },
      },
      workerState: {
        deliverable: { kind: 'worktree', owner: 'agent', actionable: false },
      },
    })
    const agentOwnedActionable = agent({
      ...agentOwnedBlocked,
      id: 'w-agent-wt',
      workerState: {
        deliverable: { kind: 'worktree', owner: 'agent', actionable: true },
      },
    })
    const escalatedToUser = agent({
      ...agentOwnedBlocked,
      id: 'w-agent-escalated',
      workerState: {
        deliverable: { kind: 'worktree', owner: 'user', actionable: true },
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
      workerState: {
        deliverable: { kind: 'worktree', owner: 'user', actionable: false, settledReason: 'merged' },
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
      workerState: {
        deliverable: { kind: 'worktree', owner: 'user', actionable: true },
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

    expect(isWorkerActionableForApply(agentOwnedBlocked)).toBe(false)
    expect(isWorkerActionableForApply(agentOwnedActionable)).toBe(true)
    expect(isWorkerActionableForApply(settledMergedWt)).toBe(false)
    expect(isWorkerActionableForApply(userUnmergedWt)).toBe(true)
    expect(isWorkerActionableForApply(escalatedToUser)).toBe(true)

    const summary = globalAttentionSummary({
      'p-main': idleParent,
      'w-agent-blocked': agentOwnedBlocked,
      'w-agent-wt': agentOwnedActionable,
      'w-merged': settledMergedWt,
      'w-user-wt': userUnmergedWt,
      'w-int': interruptedRev,
    })
    expect(summary.readyWorkers.map((w) => w.id)).toEqual(['w-user-wt'])
    expect(summary.problems.map((w) => w.id)).toEqual(['w-int'])

    const escalatedSummary = globalAttentionSummary({
      'p-main': { ...idleParent, collaborationStopped: true },
      'w-agent-escalated': escalatedToUser,
      'w-user-wt': userUnmergedWt,
    })
    expect(escalatedSummary.readyWorkers.map((w) => w.id).sort()).toEqual(['w-agent-escalated', 'w-user-wt'])

    const phases = groupWorkersByPhase([agentOwnedActionable, userUnmergedWt])
    expect(phases.map((p) => p.wakeGroupId ?? p.id)).toEqual(['stage-1', 'w:w-user-wt'])
  })

  it('ignores legacy collaborationStopped on timed-out leaf workers and scheduled runs without queued inbox', () => {
    const parent = agent({ id: 'p-main', status: 'idle', collaborationStopped: false })
    const legacyTimedOutLeaf = agent({
      id: 'w-legacy-timeout',
      parentId: 'p-main',
      status: 'error',
      requiresAttention: false,
      attentionReason: 'error',
      collaborationStopped: true,
      lineage: {
        parentAgentId: 'p-main',
        visibility: 'supervised',
        role: 'worker',
        managedBy: 'agent',
        outcome: 'failed',
      },
    })
    const legacyScheduledRun = agent({
      id: 'auto-1',
      status: 'error',
      scheduled: true,
      requiresAttention: false,
      collaborationStopped: true,
    })
    const nestedWorkerWithQueuedInbox = agent({
      id: 'w-nested-queued',
      parentId: 'p-main',
      status: 'idle',
      collaborationStopped: true,
      pendingInboxCount: 2,
      lineage: {
        parentAgentId: 'p-main',
        visibility: 'supervised',
        role: 'worker',
      },
    })
    const userPausedRoot = agent({
      id: 'p-paused',
      status: 'idle',
      collaborationStopped: true,
    })

    expect(isCollaborationPaused(legacyTimedOutLeaf)).toBe(false)
    expect(isCollaborationPaused(legacyScheduledRun)).toBe(false)
    expect(isCollaborationPaused(nestedWorkerWithQueuedInbox)).toBe(true)
    expect(isCollaborationPaused(userPausedRoot)).toBe(true)

    const summary = globalAttentionSummary({
      'p-main': parent,
      'w-legacy-timeout': legacyTimedOutLeaf,
      'auto-1': legacyScheduledRun,
      'w-nested-queued': nestedWorkerWithQueuedInbox,
      'p-paused': userPausedRoot,
    })
    expect(summary.problems.map((a) => a.id).sort()).toEqual(['p-paused', 'w-nested-queued'])
    expect(summary.total).toBe(2)
  })

  it('classifies circuit-breaker states consistently across user roots, scheduled runs, supervised workers, and promoted chats', () => {
    const userRootBreaker = agent({
      id: 'root-cb',
      status: 'idle',
      consecutiveWorkerFailures: 3,
      requiresAttention: false,
    })
    const scheduledTornDownRead = agent({
      id: 'auto-cb-read',
      status: 'error',
      scheduled: true,
      consecutiveWorkerFailures: 3,
      requiresAttention: false,
      pendingInboxCount: 0,
    })
    const scheduledTornDownUnread = agent({
      id: 'auto-cb-unread',
      status: 'error',
      scheduled: true,
      consecutiveWorkerFailures: 3,
      requiresAttention: true,
      pendingInboxCount: 0,
    })
    const scheduledWithInbox = agent({
      id: 'auto-cb-queued',
      status: 'idle',
      scheduled: true,
      consecutiveWorkerFailures: 3,
      pendingInboxCount: 2,
    })
    const workerTornDownUnread = agent({
      id: 'w-cb-unread',
      parentId: 'root-cb',
      status: 'error',
      consecutiveWorkerFailures: 3,
      requiresAttention: true,
      pendingInboxCount: 0,
      lineage: { parentAgentId: 'root-cb', visibility: 'supervised', role: 'worker' },
    })
    const workerWithInbox = agent({
      id: 'w-cb-queued',
      parentId: 'root-cb',
      status: 'idle',
      consecutiveWorkerFailures: 3,
      requiresAttention: false,
      pendingInboxCount: 3,
      lineage: { parentAgentId: 'root-cb', visibility: 'supervised', role: 'worker' },
    })
    const promotedChatBreaker = agent({
      id: 'promoted-cb',
      parentId: 'root-cb',
      status: 'idle',
      consecutiveWorkerFailures: 3,
      lineage: { parentAgentId: 'root-cb', visibility: 'promoted', role: 'worker' },
    })

    expect(isCollaborationPaused(userRootBreaker)).toBe(true)
    expect(isCollaborationPaused(scheduledTornDownRead)).toBe(false)
    expect(isCollaborationPaused(scheduledTornDownUnread)).toBe(false)
    expect(isCollaborationPaused(scheduledWithInbox)).toBe(true)
    expect(isCollaborationPaused(workerTornDownUnread)).toBe(false)
    expect(isCollaborationPaused(workerWithInbox)).toBe(true)
    expect(isCollaborationPaused(promotedChatBreaker)).toBe(true)

    const summary = globalAttentionSummary({
      'root-cb': userRootBreaker,
      'auto-cb-read': scheduledTornDownRead,
      'auto-cb-unread': scheduledTornDownUnread,
      'auto-cb-queued': scheduledWithInbox,
      'w-cb-unread': workerTornDownUnread,
      'w-cb-queued': workerWithInbox,
      'promoted-cb': promotedChatBreaker,
    })
    expect(summary.problems.map((a) => a.id).sort()).toEqual([
      'auto-cb-queued',
      'auto-cb-unread',
      'promoted-cb',
      'root-cb',
      'w-cb-queued',
      'w-cb-unread',
    ])
  })

  it('honors per-agent workerFailureLimit while preserving legacy default 3 when unset', () => {
    const raisedNotTripped = agent({
      id: 'raised-ok',
      status: 'idle',
      consecutiveWorkerFailures: 3,
      workerFailureLimit: 5,
    })
    const raisedTripped = agent({
      id: 'raised-tripped',
      status: 'idle',
      consecutiveWorkerFailures: 5,
      workerFailureLimit: 5,
    })
    const loweredTripped = agent({
      id: 'lowered-tripped',
      status: 'idle',
      consecutiveWorkerFailures: 1,
      workerFailureLimit: 1,
    })
    const legacyTripped = agent({
      id: 'legacy-tripped',
      status: 'idle',
      consecutiveWorkerFailures: 3,
    })

    expect(isCollaborationPaused(raisedNotTripped)).toBe(false)
    expect(isCollaborationPaused(raisedTripped)).toBe(true)
    expect(isCollaborationPaused(loweredTripped)).toBe(true)
    expect(isCollaborationPaused(legacyTripped)).toBe(true)

    const summary = globalAttentionSummary({
      'raised-ok': raisedNotTripped,
      'raised-tripped': raisedTripped,
      'lowered-tripped': loweredTripped,
      'legacy-tripped': legacyTripped,
    })
    expect(summary.problems.map((a) => a.id).sort()).toEqual(['legacy-tripped', 'lowered-tripped', 'raised-tripped'])
  })
})
