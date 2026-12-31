import { beforeEach, describe, expect, it } from 'vitest'
import { globalAttentionCount } from './attention'
import { type Agent, type Permission, supervisedWorkersOf } from './model'
import {
  cachedAttentionCount,
  cachedBubbledPending,
  cachedLatestAgentIdByTitle,
  cachedStableAttentionSummary,
  cachedSupervisedIndex,
  cachedSupervisedWorkers,
  cachedWorkspaceAgents,
  clearOrchestrationSelectorCaches,
  conciseReplyExcerpt,
  formatOrchStats,
  indexSupervisedWorkers,
  resolveWorkerPrimaryAction,
  rowStatusFromWorkers,
  sortWorkersForDisplay,
  summarizeSquadFromWorkers,
  workerHasUnappliedArtifacts,
  workerHasUnappliedDiff,
} from './orchestrationSelectors'
import { rowStatus } from './sidebar'

const makePermission = (over: Partial<Permission> = {}): Permission => ({
  id: 'p1',
  kind: 'tool',
  title: 'Bash',
  description: 'npm test',
  actions: [],
  ...over,
})

const makeAgent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1',
  workspaceId: 'w1',
  title: 'Main task',
  provider: 'claude',
  cwd: '/workspace',
  modes: [],
  createdAt: '2026-12-04T00:00:00Z',
  updatedAt: '2026-12-04T00:00:00Z',
  status: 'idle',
  requiresAttention: false,
  archived: false,
  pinned: false,
  pending: [],
  lastUserMessageAt: '',
  ...over,
})

const makeWorker = (over: Partial<Agent> = {}): Agent =>
  makeAgent({
    id: 'worker-1',
    parentId: 'root',
    provider: 'codex',
    lineage: {
      parentAgentId: 'root',
      visibility: 'supervised',
      role: 'worker',
      isolation: 'shared-readonly',
      ...over.lineage,
    },
    ...over,
  })

beforeEach(() => {
  clearOrchestrationSelectorCaches()
})

describe('workerHasUnappliedDiff and workerHasUnappliedArtifacts', () => {
  it('classifies actionable worktree and artifact deliverables accurately', () => {
    const wt = makeWorker({
      id: 'w-wt',
      workerState: { deliverable: { kind: 'worktree', owner: 'user', actionable: true } },
    })
    const art = makeWorker({
      id: 'w-art',
      workerState: { deliverable: { kind: 'artifacts', owner: 'user', actionable: true } },
    })
    const settled = makeWorker({
      id: 'w-settled',
      lineage: { appliedAt: '2026-12-04T01:00:00Z' },
      workerState: { deliverable: { kind: 'worktree', owner: 'user', actionable: true } },
    })
    const running = makeWorker({
      id: 'w-run',
      status: 'running',
      workerState: { deliverable: { kind: 'artifacts', owner: 'user', actionable: true } },
    })
    const nonActionable = makeWorker({
      id: 'w-done',
      workerState: { deliverable: { kind: 'worktree', owner: 'user', actionable: false } },
    })

    expect(workerHasUnappliedDiff(wt)).toBe(true)
    expect(workerHasUnappliedArtifacts(wt)).toBe(false)
    expect(workerHasUnappliedDiff(art)).toBe(false)
    expect(workerHasUnappliedArtifacts(art)).toBe(true)
    expect(workerHasUnappliedDiff(settled)).toBe(false)
    expect(workerHasUnappliedArtifacts(running)).toBe(false)
    expect(workerHasUnappliedDiff(nonActionable)).toBe(false)
  })
})

describe('sortWorkersForDisplay', () => {
  it('orders by urgency tier and tie-breaks by recency without mutating input', () => {
    const idleOld = makeWorker({ id: 'idle-old', updatedAt: '2026-12-04T01:00:00Z' })
    const idleNew = makeWorker({ id: 'idle-new', updatedAt: '', createdAt: '2026-12-04T01:05:00Z' })
    const attention = makeWorker({ id: 'attn', requiresAttention: true, updatedAt: '2026-12-04T01:00:00Z' })
    const diffReady = makeWorker({
      id: 'diff',
      updatedAt: '2026-12-04T01:10:00Z',
      workerState: { deliverable: { kind: 'worktree', owner: 'user', actionable: true } },
    })
    const artifactsReady = makeWorker({
      id: 'art',
      updatedAt: '2026-12-04T01:20:00Z',
      workerState: { deliverable: { kind: 'artifacts', owner: 'user', actionable: true } },
    })
    const failed = makeWorker({ id: 'fail', status: 'error', updatedAt: '2026-12-04T01:05:00Z' })
    const interruptedNewer = makeWorker({
      id: 'int',
      attentionReason: 'interrupted',
      updatedAt: '2026-12-04T01:30:00Z',
    })
    const running = makeWorker({ id: 'run', status: 'running', updatedAt: '2026-12-04T01:00:00Z' })
    const waiting = makeWorker({
      id: 'wait',
      status: 'running',
      pending: [makePermission()],
      updatedAt: '2026-12-04T00:50:00Z',
    })

    const input = [idleOld, idleNew, attention, diffReady, artifactsReady, failed, interruptedNewer, running, waiting]
    const sorted = sortWorkersForDisplay(input)
    expect(sorted.map((w) => w.id)).toEqual([
      'wait',
      'run',
      'int',
      'fail',
      'art',
      'diff',
      'attn',
      'idle-new',
      'idle-old',
    ])
    expect(input[0].id).toBe('idle-old')
  })
})

describe('indexSupervisedWorkers', () => {
  it('traverses direct children and nested grandchildren while excluding archived, handoff, and promoted descendants', () => {
    const root = makeAgent({ id: 'root' })
    const w1 = makeWorker({ id: 'w1', createdAt: '2026-12-04T00:01:00Z' })
    const grandchild = makeWorker({
      id: 'w1-child',
      parentId: 'w1',
      createdAt: '2026-12-04T00:02:00Z',
      lineage: { parentAgentId: 'w1', visibility: 'supervised', role: 'reviewer' },
    })
    const lineageOnlyChild = makeAgent({
      id: 'w-lineage',
      createdAt: '2026-12-04T00:02:30Z',
      lineage: { parentAgentId: 'root', visibility: 'supervised', role: 'worker' },
    })
    const promoted = makeAgent({
      id: 'promoted',
      parentId: 'root',
      createdAt: '2026-12-04T00:03:00Z',
      lineage: { parentAgentId: 'root', visibility: 'promoted', role: 'side' },
    })
    const promotedChild = makeWorker({
      id: 'promoted-child',
      parentId: 'promoted',
      createdAt: '2026-12-04T00:04:00Z',
      lineage: { parentAgentId: 'promoted', visibility: 'supervised', role: 'worker' },
    })
    const archived = makeWorker({ id: 'archived', archived: true, createdAt: '2026-12-04T00:05:00Z' })
    const handoff = makeAgent({
      id: 'handoff',
      parentId: 'root',
      createdAt: '2026-12-04T00:06:00Z',
      lineage: { parentAgentId: 'root', visibility: 'supervised', role: 'handoff' },
    })
    const agents = {
      root,
      w1,
      'w1-child': grandchild,
      'w-lineage': lineageOnlyChild,
      promoted,
      'promoted-child': promotedChild,
      archived,
      handoff,
    }

    const index = indexSupervisedWorkers(agents)
    expect(index.get('root')?.map((a) => a.id)).toEqual(['w1', 'w1-child', 'w-lineage', 'promoted'])
    expect(index.get('root')?.map((a) => a.id)).toEqual(supervisedWorkersOf(agents, 'root').map((a) => a.id))
    expect(index.get('promoted')?.map((a) => a.id)).toEqual(['promoted-child'])
    expect(index.get('w1-child')).toBeUndefined()
    expect(index.get('unknown')).toBeUndefined()
  })

  it('guards against cyclic parent links without looping infinitely', () => {
    const a = makeWorker({
      id: 'a',
      parentId: 'b',
      createdAt: '2026-12-04T00:01:00Z',
      lineage: { parentAgentId: 'b', visibility: 'supervised', role: 'worker' },
    })
    const b = makeWorker({
      id: 'b',
      parentId: 'a',
      createdAt: '2026-12-04T00:02:00Z',
      lineage: { parentAgentId: 'a', visibility: 'supervised', role: 'worker' },
    })
    const index = indexSupervisedWorkers({ a, b })
    expect(index.get('a')?.map((x) => x.id)).toEqual(['b'])
    expect(index.get('b')?.map((x) => x.id)).toEqual(['a'])
  })
})

describe('rowStatusFromWorkers', () => {
  it('combines parent own status with urgent supervised worker statuses and ignores archived or promoted workers', () => {
    const parent = makeAgent({ id: 'root', status: 'idle' })
    expect(rowStatusFromWorkers(parent, [])).toBe('idle')

    const archivedNeedsYou = makeWorker({
      id: 'w-arch',
      archived: true,
      pending: [makePermission()],
    })
    const promotedRunning = makeAgent({
      id: 'w-prom',
      parentId: 'root',
      status: 'running',
      lineage: { parentAgentId: 'root', visibility: 'promoted', role: 'side' },
    })
    const idleAttention = makeWorker({ id: 'w-done', requiresAttention: true })
    expect(rowStatusFromWorkers(parent, [archivedNeedsYou, promotedRunning, idleAttention])).toBe('idle')

    const running = makeWorker({ id: 'w-run', status: 'initializing' })
    const failed = makeWorker({ id: 'w-fail', status: 'error', requiresAttention: true })
    const errorNotAttention = makeWorker({ id: 'w-err-quiet', status: 'error', requiresAttention: false })
    const needsYou = makeWorker({ id: 'w-wait', status: 'running', pending: [makePermission()] })

    expect(rowStatusFromWorkers(parent, [errorNotAttention])).toBe('idle')
    expect(rowStatusFromWorkers(parent, [running])).toBe('running')
    expect(rowStatusFromWorkers(parent, [running, failed])).toBe('failed')
    expect(rowStatusFromWorkers(parent, [running, failed, needsYou])).toBe('needs-you')

    const agents = { root: parent, 'w-run': running, 'w-fail': failed }
    expect(rowStatusFromWorkers(parent, indexSupervisedWorkers(agents).get('root') ?? [])).toBe(
      rowStatus(parent, agents),
    )
  })
})

describe('summarizeSquadFromWorkers', () => {
  it('aggregates counts, diffs, providers, breaker/paused flags, and featuredWorker', () => {
    const parent = makeAgent({
      id: 'root',
      provider: 'claude',
      consecutiveWorkerFailures: 3,
      pendingInboxCount: 4,
    })
    const wRun = makeWorker({
      id: 'w-run',
      provider: 'codex',
      status: 'running',
      updatedAt: '2026-12-04T01:10:00Z',
      lineage: { diffStat: { additions: 10, deletions: 2, files: ['a.ts'] } },
    })
    const wWait = makeWorker({
      id: 'w-wait',
      provider: 'gemini',
      status: 'running',
      updatedAt: '2026-12-04T01:00:00Z',
      pending: [makePermission({ id: 'p1' }), makePermission({ id: 'p2' })],
    })
    const wFail = makeWorker({
      id: 'w-fail',
      provider: 'codex',
      status: 'error',
      updatedAt: '2026-12-04T01:05:00Z',
      lineage: { diffStat: { additions: 5, deletions: 8, files: ['b.ts'] } },
    })

    const summary = summarizeSquadFromWorkers(parent, [wRun, wFail, wWait])
    expect(summary.workers.map((w) => w.id)).toEqual(['w-wait', 'w-run', 'w-fail'])
    expect(summary.featuredWorker?.id).toBe('w-wait')
    expect(summary.runningCount).toBe(2)
    expect(summary.waitingCount).toBe(2)
    expect(summary.failedCount).toBe(1)
    expect(summary.additions).toBe(15)
    expect(summary.deletions).toBe(10)
    expect(summary.breakerTripped).toBe(true)
    expect(summary.paused).toBe(true)
    expect(summary.queuedCount).toBe(4)
    expect(summary.participantProviders).toEqual(['claude', 'gemini', 'codex'])

    const solo = summarizeSquadFromWorkers(makeAgent({ id: 'solo', provider: 'claude' }), [])
    expect(solo.workers).toEqual([])
    expect(solo.featuredWorker).toBeUndefined()
    expect(solo.participantProviders).toEqual([])
    expect(solo.breakerTripped).toBe(false)
    expect(solo.paused).toBe(false)
  })

  it('respects custom workerFailureLimit when reporting breakerTripped and paused', () => {
    const underLimit = summarizeSquadFromWorkers(
      makeAgent({ id: 'p-high', provider: 'claude', consecutiveWorkerFailures: 3, workerFailureLimit: 5 }),
      [],
    )
    expect(underLimit.breakerTripped).toBe(false)
    expect(underLimit.paused).toBe(false)

    const atHigherLimit = summarizeSquadFromWorkers(
      makeAgent({ id: 'p-high-hit', provider: 'claude', consecutiveWorkerFailures: 5, workerFailureLimit: 5 }),
      [],
    )
    expect(atHigherLimit.breakerTripped).toBe(true)
    expect(atHigherLimit.paused).toBe(true)

    const atLowerLimit = summarizeSquadFromWorkers(
      makeAgent({ id: 'p-low-hit', provider: 'claude', consecutiveWorkerFailures: 1, workerFailureLimit: 1 }),
      [],
    )
    expect(atLowerLimit.breakerTripped).toBe(true)
    expect(atLowerLimit.paused).toBe(true)
  })
})

describe('resolveWorkerPrimaryAction', () => {
  it('picks the highest-priority primary CTA across lifecycle states', () => {
    expect(resolveWorkerPrimaryAction(makeWorker({ status: 'running' }), { hasParent: true, hasReply: true })).toEqual({
      kind: 'stop',
    })

    const unappliedDiff = makeWorker({
      lineage: { isolation: 'worktree', diffStat: { additions: 12, deletions: 3, files: ['a.ts', 'b.ts'] } },
      workerState: { deliverable: { kind: 'worktree', owner: 'user', actionable: true } },
    })
    expect(resolveWorkerPrimaryAction(unappliedDiff, { hasParent: true, hasReply: true })).toEqual({
      kind: 'diff',
      fileCount: 2,
      emphasized: true,
    })

    const appliedDiff = makeWorker({
      lineage: {
        isolation: 'worktree',
        appliedAt: '2026-12-04T02:00:00Z',
        diffStat: { additions: 0, deletions: 4, files: ['a.ts'] },
      },
      workerState: { deliverable: { kind: 'worktree', owner: 'user', actionable: false } },
    })
    expect(resolveWorkerPrimaryAction(appliedDiff, { hasParent: true, hasReply: true })).toEqual({
      kind: 'diff',
      fileCount: 1,
      emphasized: false,
    })

    const removedWorktree = makeWorker({
      lineage: {
        isolation: 'worktree',
        worktreeRemoved: true,
        diffStat: { additions: 5, deletions: 0, files: ['a.ts'] },
      },
      workerState: { deliverable: { kind: 'worktree', owner: 'user', actionable: true } },
    })
    expect(resolveWorkerPrimaryAction(removedWorktree, { hasParent: true, hasReply: true })).toEqual({
      kind: 'send-to-main',
      emphasized: false,
    })

    const unappliedArtifacts = makeWorker({
      lineage: {
        isolation: 'isolated-dir',
        artifacts: [
          { relativePath: 'a.md', sizeBytes: 100, modifiedAt: '' },
          { relativePath: 'b.md', sizeBytes: 200, modifiedAt: '' },
        ],
      },
      workerState: { deliverable: { kind: 'artifacts', owner: 'user', actionable: true } },
    })
    expect(resolveWorkerPrimaryAction(unappliedArtifacts, { hasParent: true, hasReply: true })).toEqual({
      kind: 'artifacts',
      count: 2,
      emphasized: true,
    })

    const settledArtifacts = makeWorker({
      lineage: {
        isolation: 'isolated-dir',
        settledAt: '2026-12-04T02:00:00Z',
        artifacts: [{ relativePath: 'a.md', sizeBytes: 100, modifiedAt: '' }],
      },
      workerState: { deliverable: { kind: 'artifacts', owner: 'user', actionable: false } },
    })
    expect(resolveWorkerPrimaryAction(settledArtifacts, { hasParent: true, hasReply: true })).toEqual({
      kind: 'artifacts',
      count: 1,
      emphasized: false,
    })

    const readonly = makeWorker({ lineage: { isolation: 'shared-readonly' } })
    expect(resolveWorkerPrimaryAction(readonly, { hasParent: true, hasReply: true })).toEqual({
      kind: 'send-to-main',
      emphasized: false,
    })
    expect(resolveWorkerPrimaryAction(readonly, { hasParent: false, hasReply: true })).toBeNull()
    expect(resolveWorkerPrimaryAction(readonly, { hasParent: true, hasReply: false })).toBeNull()
  })
})

describe('conciseReplyExcerpt and formatOrchStats', () => {
  it('strips markdown formatting and truncates cleanly', () => {
    expect(
      conciseReplyExcerpt(
        '### Summary\nFound **2** bugs in [auth.ts](file:///auth.ts)\n```ts\nconst hidden = 1\n```\n> Ready',
      ),
    ).toBe('Summary Found 2 bugs in auth.ts Ready')
    expect(conciseReplyExcerpt('```ts\nonly code\n```')).toBe('')
    expect(conciseReplyExcerpt('abcdefghij', 6)).toBe('abcde…')
  })

  it('formats duration and cost combinations', () => {
    expect(formatOrchStats(undefined)).toBe('')
    expect(formatOrchStats({ totalWorkers: 1, activeWorkers: 0, totalDurationMs: 500, totalCostUsd: 0 })).toBe('')
    expect(formatOrchStats({ totalWorkers: 1, activeWorkers: 0, totalDurationMs: 12_400 })).toBe('12s')
    expect(formatOrchStats({ totalWorkers: 2, activeWorkers: 0, totalDurationMs: 74_000, totalCostUsd: 0.12 })).toBe(
      '1m 14s · $0.12',
    )
    expect(formatOrchStats({ totalWorkers: 1, activeWorkers: 0, totalCostUsd: 0.004 })).toBe('<$0.01')
  })
})

describe('WeakMap selector caches and clearOrchestrationSelectorCaches', () => {
  it('preserves reference stability across snapshots and invalidates on relevant changes or cache clear', () => {
    const root = makeAgent({ id: 'root', workspaceId: 'ws-1', title: 'Main', updatedAt: '2026-12-04T01:00:00Z' })
    const perm = makePermission({ id: 'p1', title: 'Run tests' })
    const w1 = makeWorker({
      id: 'w1',
      workspaceId: 'ws-1',
      status: 'running',
      pending: [perm],
      createdAt: '2026-12-04T00:01:00Z',
      updatedAt: '2026-12-04T01:00:00Z',
    })
    const other = makeAgent({ id: 'other', workspaceId: 'ws-2', title: 'Main', updatedAt: '2026-12-04T02:00:00Z' })

    const snap1 = { root, w1, other }
    const snap2 = { ...snap1, other: { ...other, updatedAt: '2026-12-04T03:00:00Z' } }

    expect(cachedAttentionCount(snap1)).toBe(globalAttentionCount(snap1))
    expect(cachedAttentionCount(snap1)).toBe(1)

    const idx1 = cachedSupervisedIndex(snap1)
    expect(cachedSupervisedIndex(snap1)).toBe(idx1)
    expect(cachedSupervisedIndex(snap2)).not.toBe(idx1)

    const workers1 = cachedSupervisedWorkers(snap1, 'root')
    expect(cachedSupervisedWorkers(snap1, 'root')).toBe(workers1)
    expect(cachedSupervisedWorkers(snap2, 'root')).toBe(workers1)
    expect(cachedSupervisedWorkers(snap1, 'other')).toBe(cachedSupervisedWorkers(snap2, 'missing'))

    const ws1 = cachedWorkspaceAgents(snap1, 'ws-1')
    expect(cachedWorkspaceAgents(snap1, 'ws-1')).toBe(ws1)
    expect(cachedWorkspaceAgents(snap2, 'ws-1')).toBe(ws1)
    expect(cachedWorkspaceAgents(snap1, undefined)).toBe(cachedWorkspaceAgents(snap1, 'ws-empty'))
    expect(ws1.map((a) => a.id)).toEqual(['root'])

    const pend1 = cachedBubbledPending(snap1, 'root')
    expect(cachedBubbledPending(snap1, 'root')).toBe(pend1)
    expect(cachedBubbledPending(snap2, 'root')).toBe(pend1)
    expect(pend1).toEqual({ agent: w1, permission: perm, fromWorker: true })

    const sum1 = cachedStableAttentionSummary(snap1)
    expect(cachedStableAttentionSummary(snap1)).toBe(sum1)
    expect(cachedStableAttentionSummary(snap2)).toBe(sum1)

    expect(cachedLatestAgentIdByTitle(snap1, 'Main')).toBe('other')
    expect(cachedLatestAgentIdByTitle(snap1, 'Missing')).toBeUndefined()

    const snapChanged = {
      ...snap2,
      w1: { ...w1, pending: [makePermission({ id: 'p1', title: 'Updated command' })] },
    }
    const workersChanged = cachedSupervisedWorkers(snapChanged, 'root')
    expect(workersChanged).not.toBe(workers1)
    const pendChanged = cachedBubbledPending(snapChanged, 'root')
    expect(pendChanged).not.toBe(pend1)
    expect(pendChanged?.permission.title).toBe('Updated command')
    const sumChanged = cachedStableAttentionSummary(snapChanged)
    expect(sumChanged).not.toBe(sum1)

    const snapCleared = { ...snapChanged, w1: { ...w1, pending: [] } }
    expect(cachedBubbledPending(snapCleared, 'root')).toBeUndefined()

    clearOrchestrationSelectorCaches()
    expect(cachedSupervisedIndex(snap1)).not.toBe(idx1)
    expect(cachedSupervisedWorkers({ ...snap1 }, 'root')).not.toBe(workers1)
    expect(cachedWorkspaceAgents({ ...snap1 }, 'ws-1')).not.toBe(ws1)
    expect(cachedBubbledPending({ ...snap1 }, 'root')).not.toBe(pend1)
    expect(cachedStableAttentionSummary({ ...snap1 })).not.toBe(sum1)
  })

  it('bounds selector caches cleanly when querying more than 64 distinct keys', () => {
    const agents: Record<string, Agent> = {}
    for (let i = 0; i < 80; i++) {
      agents[`a-${i}`] = makeAgent({ id: `a-${i}`, workspaceId: `ws-${i}` })
    }
    for (let i = 0; i < 80; i++) {
      expect(cachedWorkspaceAgents(agents, `ws-${i}`).map((a) => a.id)).toEqual([`a-${i}`])
    }
    expect(cachedWorkspaceAgents(agents, 'ws-0').map((a) => a.id)).toEqual(['a-0'])
    expect(cachedWorkspaceAgents(agents, 'ws-79').map((a) => a.id)).toEqual(['a-79'])
  })
})
