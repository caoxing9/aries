import { afterEach, describe, expect, it, vi } from 'vitest'
import { globalAttentionCount, globalAttentionSummary } from '@aries/core/attention'
import { type Agent, type BoardItem, supervisedWorkersOf } from '@aries/core/model'
import { resolveSelectiveApplyPaths } from '@aries/core/orchestration'
import {
  cachedAttentionCount,
  cachedBubbledPending,
  cachedLatestAgentIdByTitle,
  cachedSupervisedWorkers,
  cachedWorkspaceAgents,
  conciseReplyExcerpt,
  formatOrchStats,
  indexSupervisedWorkers,
  resolveWorkerPrimaryAction,
  rowStatusFromWorkers,
  sortWorkersForDisplay,
  summarizeSquadFromWorkers,
  workerHasUnappliedArtifacts,
  workerHasUnappliedDiff,
} from '@aries/core/orchestrationSelectors'
import type { Session } from '@aries/core/session'
import { rowStatus } from '@aries/core/sidebar'
import { formatBytes } from '@aries/core/text'
import type { Item } from '@aries/core/timeline'
import { useChat } from '@/features/chat/store'
import { useActive } from '@/lib/app'
import { notify } from '@/lib/notice'
import { formatElapsed, subscribeTick, workerActivitySummary } from './activity'
import {
  applyWorkerChanges,
  clearBoard,
  closeBoardPreview,
  deleteBoardItem,
  sendWorkerReplyToMain,
  useMobileOrch,
} from './store'

vi.mock('@/lib/app', async () => {
  const { create } = await import('zustand')
  const useActive = create<{ session: Session | null; onScreen: string | null; foreground: boolean }>(() => ({
    session: null,
    onScreen: null,
    foreground: true,
  }))
  return { useActive, session: () => useActive.getState().session }
})

vi.mock('@/lib/i18n', async () => {
  const core = await import('@aries/core/i18n')
  return { t: core.t, tf: core.tf, tn: core.tn, isZh: core.isZh }
})

vi.mock('@/lib/notice', () => ({ notify: vi.fn() }))
vi.mock('@/lib/pictures', () => ({ keepPictures: () => {} }))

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

describe('mobile orchestration attention integration', () => {
  it('reuses shared globalAttentionSummary across decisions, problems, ready workers, and done chats', () => {
    const parent = makeAgent({
      id: 'root',
      consecutiveWorkerFailures: 3,
      updatedAt: '2026-12-04T02:00:00Z',
    })
    const workerPending = makeAgent({
      id: 'w1',
      parentId: 'root',
      status: 'running',
      lineage: { parentAgentId: 'root', visibility: 'supervised', role: 'worker', isolation: 'worktree' },
      pending: [{ id: 'p1', kind: 'tool', title: 'Bash', description: 'npm test', actions: [] }],
    })
    const workerIsoReady = makeAgent({
      id: 'w2',
      parentId: 'root',
      status: 'idle',
      updatedAt: '2026-12-04T01:30:00Z',
      lineage: {
        parentAgentId: 'root',
        visibility: 'supervised',
        role: 'worker',
        isolation: 'isolated-dir',
        runDir: '/boards/root/runs/w2',
        artifacts: [{ relativePath: 'brief.md', sizeBytes: 420, modifiedAt: '2026-12-04T01:30:00Z' }],
      },
      workerState: {
        deliverable: { kind: 'artifacts', owner: 'user', actionable: true },
      },
    })
    const workerUnreadReview = makeAgent({
      id: 'w3',
      parentId: 'root',
      status: 'idle',
      requiresAttention: true,
      attentionReason: 'finished',
      updatedAt: '2026-12-04T01:45:00Z',
      lineage: {
        parentAgentId: 'root',
        visibility: 'supervised',
        role: 'worker',
        isolation: 'shared-readonly',
        notifyParent: false,
      },
    })
    const doneChat = makeAgent({
      id: 'chat-2',
      status: 'idle',
      requiresAttention: true,
      attentionReason: 'finished',
    })

    const agents = { root: parent, w1: workerPending, w2: workerIsoReady, w3: workerUnreadReview, 'chat-2': doneChat }
    const summary = globalAttentionSummary(agents)
    expect(summary.decisions).toHaveLength(1)
    expect(summary.decisions[0].agent.id).toBe('w1')
    expect(summary.decisions[0].parent?.id).toBe('root')
    expect(summary.problems.map((a) => a.id)).toEqual(['root'])
    expect(summary.readyWorkers.map((a) => a.id)).toEqual(['w2'])
    expect(summary.total).toBe(3)
    expect(globalAttentionCount(agents)).toBe(3)
    expect(rowStatus(parent, agents)).toBe('needs-you')
  })

  it('respects custom workerFailureLimit in globalAttentionSummary while keeping legacy default 3', () => {
    const raised = makeAgent({
      id: 'raised',
      consecutiveWorkerFailures: 3,
      workerFailureLimit: 5,
    })
    const lowered = makeAgent({
      id: 'lowered',
      consecutiveWorkerFailures: 1,
      workerFailureLimit: 1,
    })
    const legacy = makeAgent({
      id: 'legacy',
      consecutiveWorkerFailures: 3,
    })
    const summary = globalAttentionSummary({ raised, lowered, legacy })
    expect(summary.problems.map((a) => a.id).sort()).toEqual(['legacy', 'lowered'])
  })
})

describe('mobile display-first squad summary, priority ordering, and primary CTA', () => {
  it('orders workers by urgency and summarizes squad providers, counts, and diffs cleanly', () => {
    const parent = makeAgent({ id: 'root', provider: 'claude', pendingInboxCount: 2 })
    const done = makeAgent({
      id: 'w-done',
      parentId: 'root',
      provider: 'gemini',
      updatedAt: '2026-12-04T01:00:00Z',
      lineage: { parentAgentId: 'root', visibility: 'supervised', role: 'worker', isolation: 'shared-readonly' },
    })
    const diffReady = makeAgent({
      id: 'w-diff',
      parentId: 'root',
      provider: 'codex',
      updatedAt: '2026-12-04T01:10:00Z',
      lineage: {
        parentAgentId: 'root',
        visibility: 'supervised',
        role: 'worker',
        isolation: 'worktree',
        diffStat: { additions: 38, deletions: 12, files: ['src/auth.ts', 'src/auth.test.ts'] },
      },
      workerState: {
        deliverable: { kind: 'worktree', owner: 'user', actionable: true },
      },
    })
    const failed = makeAgent({
      id: 'w-fail',
      parentId: 'root',
      provider: 'grok',
      status: 'error',
      updatedAt: '2026-12-04T01:05:00Z',
      lineage: { parentAgentId: 'root', visibility: 'supervised', role: 'worker', isolation: 'shared-readonly' },
    })
    const running = makeAgent({
      id: 'w-run',
      parentId: 'root',
      provider: 'codex',
      status: 'running',
      updatedAt: '2026-12-04T01:20:00Z',
      lineage: { parentAgentId: 'root', visibility: 'supervised', role: 'worker', isolation: 'worktree' },
    })
    const waiting = makeAgent({
      id: 'w-wait',
      parentId: 'root',
      provider: 'antigravity',
      status: 'running',
      updatedAt: '2026-12-04T01:15:00Z',
      pending: [{ id: 'p1', kind: 'tool', title: 'Bash', description: 'cargo test', actions: [] }],
      lineage: { parentAgentId: 'root', visibility: 'supervised', role: 'worker', isolation: 'worktree' },
    })

    const agents = {
      root: parent,
      'w-done': done,
      'w-diff': diffReady,
      'w-fail': failed,
      'w-run': running,
      'w-wait': waiting,
    }
    expect(sortWorkersForDisplay([done, diffReady, failed, running, waiting]).map((w) => w.id)).toEqual([
      'w-wait',
      'w-run',
      'w-fail',
      'w-diff',
      'w-done',
    ])

    const indexed = indexSupervisedWorkers(agents)
    const squad = summarizeSquadFromWorkers(parent, cachedSupervisedWorkers(agents, parent.id))
    expect(summarizeSquadFromWorkers(parent, indexed.get(parent.id) ?? [])).toEqual(squad)
    expect(rowStatusFromWorkers(parent, indexed.get(parent.id) ?? [])).toBe(rowStatus(parent, agents))
    expect(squad.workers.map((w) => w.id)).toEqual(['w-wait', 'w-run', 'w-fail', 'w-diff', 'w-done'])
    expect(squad.featuredWorker?.id).toBe('w-wait')
    expect(squad.runningCount).toBe(2)
    expect(squad.waitingCount).toBe(1)
    expect(squad.failedCount).toBe(1)
    expect(squad.additions).toBe(38)
    expect(squad.deletions).toBe(12)
    expect(squad.queuedCount).toBe(2)
    expect(squad.paused).toBe(false)
    expect(squad.participantProviders).toEqual(['claude', 'antigravity', 'codex', 'grok', 'gemini'])

    const solo = makeAgent({ id: 'solo', provider: 'claude' })
    const soloSquad = summarizeSquadFromWorkers(solo, cachedSupervisedWorkers({ solo }, solo.id))
    expect(soloSquad.workers).toHaveLength(0)
    expect(soloSquad.participantProviders).toEqual([])
  })

  it('indexes multi-level root -> worker -> grandchild subtrees and promoted direct children identically to supervisedWorkersOf', () => {
    const root = makeAgent({ id: 'root', provider: 'claude', status: 'idle' })
    const worker = makeAgent({
      id: 'w1',
      parentId: 'root',
      provider: 'codex',
      status: 'idle',
      createdAt: '2026-12-04T00:01:00Z',
      lineage: { parentAgentId: 'root', visibility: 'supervised', role: 'worker', isolation: 'worktree' },
    })
    const grandchild = makeAgent({
      id: 'w1-child',
      parentId: 'w1',
      provider: 'gemini',
      status: 'running',
      createdAt: '2026-12-04T00:02:00Z',
      pending: [{ id: 'p-grand', kind: 'tool', title: 'Bash', description: 'npm test', actions: [] }],
      lineage: { parentAgentId: 'w1', visibility: 'supervised', role: 'worker', isolation: 'shared-readonly' },
    })
    const promoted = makeAgent({
      id: 'promoted-1',
      parentId: 'root',
      provider: 'grok',
      status: 'idle',
      createdAt: '2026-12-04T00:03:00Z',
      lineage: { parentAgentId: 'root', visibility: 'promoted', role: 'side', isolation: 'shared-readonly' },
    })
    const promotedChild = makeAgent({
      id: 'promoted-child',
      parentId: 'promoted-1',
      provider: 'claude',
      status: 'running',
      createdAt: '2026-12-04T00:04:00Z',
      lineage: { parentAgentId: 'promoted-1', visibility: 'supervised', role: 'worker', isolation: 'shared-readonly' },
    })
    const agents = { root, w1: worker, 'w1-child': grandchild, 'promoted-1': promoted, 'promoted-child': promotedChild }

    const indexed = indexSupervisedWorkers(agents)
    expect((indexed.get('root') ?? []).map((a) => a.id)).toEqual(supervisedWorkersOf(agents, 'root').map((a) => a.id))
    expect((indexed.get('root') ?? []).map((a) => a.id)).toEqual(['w1', 'w1-child', 'promoted-1'])
    expect(summarizeSquadFromWorkers(root, indexed.get('root') ?? [])).toEqual(
      summarizeSquadFromWorkers(root, cachedSupervisedWorkers(agents, root.id)),
    )
    expect(rowStatusFromWorkers(root, indexed.get('root') ?? [])).toBe('needs-you')
    expect(cachedAttentionCount(agents)).toBe(globalAttentionCount(agents))
    const firstPending = cachedBubbledPending(agents, 'root')
    expect(firstPending?.permission.title).toBe('Bash')
    const refreshedAgents = {
      ...agents,
      'w1-child': {
        ...grandchild,
        pending: [
          { id: 'p-grand', kind: 'tool' as const, title: 'Updated Bash Warning', description: 'npm test', actions: [] },
        ],
      },
    }
    expect(cachedBubbledPending(refreshedAgents, 'root')?.permission.title).toBe('Updated Bash Warning')
    const wsFirst = cachedWorkspaceAgents(agents, 'w1')
    expect(cachedWorkspaceAgents(agents, 'w1')).toBe(wsFirst)
    expect(cachedWorkspaceAgents({ ...agents, other: makeAgent({ id: 'other', workspaceId: 'w2' }) }, 'w1')).toBe(
      wsFirst,
    )
  })

  it('resolves the single contextual primary CTA for WorkerScreen by lifecycle state', () => {
    const running = makeAgent({ id: 'w1', status: 'running' })
    expect(resolveWorkerPrimaryAction(running, { hasParent: true, hasReply: true })).toEqual({ kind: 'stop' })

    const unappliedDiff = makeAgent({
      id: 'w2',
      lineage: {
        isolation: 'worktree',
        diffStat: { additions: 14, deletions: 3, files: ['a.ts', 'b.ts'] },
      },
      workerState: {
        deliverable: { kind: 'worktree', owner: 'user', actionable: true },
      },
    })
    expect(workerHasUnappliedDiff(unappliedDiff)).toBe(true)
    expect(workerHasUnappliedArtifacts(unappliedDiff)).toBe(false)
    expect(resolveWorkerPrimaryAction(unappliedDiff, { hasParent: true, hasReply: true })).toEqual({
      kind: 'diff',
      fileCount: 2,
      emphasized: true,
    })

    const appliedDiff = makeAgent({
      id: 'w3',
      lineage: {
        isolation: 'worktree',
        appliedAt: '2026-12-04T02:00:00Z',
        diffStat: { additions: 14, deletions: 3, files: ['a.ts'] },
      },
      workerState: {
        deliverable: { kind: 'worktree', owner: 'user', actionable: false },
      },
    })
    expect(workerHasUnappliedDiff(appliedDiff)).toBe(false)
    expect(resolveWorkerPrimaryAction(appliedDiff, { hasParent: true, hasReply: true })).toEqual({
      kind: 'diff',
      fileCount: 1,
      emphasized: false,
    })

    const unappliedArtifacts = makeAgent({
      id: 'w4',
      lineage: {
        isolation: 'isolated-dir',
        artifacts: [{ relativePath: 'report.md', sizeBytes: 120, modifiedAt: '' }],
      },
      workerState: {
        deliverable: { kind: 'artifacts', owner: 'user', actionable: true },
      },
    })
    expect(workerHasUnappliedArtifacts(unappliedArtifacts)).toBe(true)
    expect(workerHasUnappliedDiff(unappliedArtifacts)).toBe(false)
    expect(resolveWorkerPrimaryAction(unappliedArtifacts, { hasParent: true, hasReply: true })).toEqual({
      kind: 'artifacts',
      count: 1,
      emphasized: true,
    })

    const textOnly = makeAgent({
      id: 'w5',
      lineage: { isolation: 'shared-readonly' },
    })
    expect(resolveWorkerPrimaryAction(textOnly, { hasParent: true, hasReply: true })).toEqual({
      kind: 'send-to-main',
      emphasized: false,
    })
    expect(resolveWorkerPrimaryAction(textOnly, { hasParent: true, hasReply: false })).toBeNull()
  })
})

describe('mobile live worker activity summaries', () => {
  it('formats elapsed durations and extracts crisp 1-line worker activity', () => {
    expect(formatElapsed(4_200)).toBe('4s')
    expect(formatElapsed(72_000)).toBe('1m 12s')
    expect(formatElapsed(3_660_000)).toBe('1h 1m')

    const waiting = makeAgent({
      status: 'running',
      pending: [{ id: 'p1', kind: 'tool', title: 'Edit auth.ts', description: '', actions: [] }],
    })
    expect(workerActivitySummary(waiting)).toBe('Waiting approval: Edit auth.ts')

    const running = makeAgent({ status: 'running' })
    const toolItems: Item[] = [
      { kind: 'reasoning', text: 'Checking locks' },
      {
        kind: 'tool',
        callId: 'c1',
        name: 'bash',
        detailType: 'shell',
        summary: 'Running cargo test --test webhook',
        status: 'running',
        detail: {},
      },
    ]
    expect(workerActivitySummary(running, toolItems)).toBe('Running cargo test --test webhook')
    expect(workerActivitySummary(running, [{ kind: 'reasoning', text: 'Thinking about edge cases' }])).toBe('Thinking…')
    expect(workerActivitySummary(running, [])).toBe('Working…')
    expect(
      workerActivitySummary(running, [
        ...toolItems,
        { kind: 'assistant', text: 'Previous turn answer' },
        { kind: 'user', text: 'Please also verify retries' },
      ]),
    ).toBe('Working…')

    const doneWithDiff = makeAgent({
      status: 'idle',
      lineage: { diffStat: { additions: 22, deletions: 5, files: ['a.ts'] } },
    })
    expect(workerActivitySummary(doneWithDiff)).toBe('Completed · +22 −5')
  })
})

describe('mobile worker apply paths, reply excerpts, and stats formatting', () => {
  it('resolves explicit selected paths in displayed order without leaking unselected or duplicate entries', () => {
    const displayed = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/b.ts']
    expect(resolveSelectiveApplyPaths(displayed, new Set(['src/a.ts', 'src/b.ts', 'src/c.ts']))).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
    ])
    expect(resolveSelectiveApplyPaths(displayed, new Set(['src/c.ts', 'src/a.ts']))).toEqual(['src/a.ts', 'src/c.ts'])
    expect(resolveSelectiveApplyPaths(displayed, new Set())).toEqual([])
  })

  it('cleans reply excerpts and formats orchestration stats and byte sizes', () => {
    const excerpt = conciseReplyExcerpt(
      '### Summary\nFound **2** lock bugs in [auth.ts](file:///auth.ts)\n```ts\nconst x = 1\n```',
    )
    expect(excerpt).toBe('Summary Found 2 lock bugs in auth.ts')

    expect(formatOrchStats({ totalWorkers: 2, activeWorkers: 0, totalDurationMs: 74_000, totalCostUsd: 0.12 })).toBe(
      '1m 14s · $0.12',
    )
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
  })
})

describe('mobile cached worker lookups for streaming-hot selectors', () => {
  const root = makeAgent({ id: 'root' })
  const worker = (over: Partial<Agent>): Agent =>
    makeAgent({
      parentId: 'root',
      provider: 'codex',
      model: 'gpt-5.4',
      lineage: { parentAgentId: 'root', visibility: 'supervised', role: 'worker', isolation: 'shared-readonly' },
      ...over,
    })

  it('serves supervised workers from a cached index, reference-stable across unrelated updates', () => {
    const w1 = worker({ id: 'w1', createdAt: '2026-12-04T00:01:00Z' })
    const w2 = worker({ id: 'w2', createdAt: '2026-12-04T00:02:00Z', status: 'running' })
    const gone = worker({ id: 'gone', archived: true, createdAt: '2026-12-04T00:03:00Z' })
    const agents = { root, w1, w2, gone }

    const first = cachedSupervisedWorkers(agents, 'root')
    expect(first.map((a) => a.id)).toEqual(supervisedWorkersOf(agents, 'root').map((a) => a.id))
    expect(cachedSupervisedWorkers(agents, 'root')).toBe(first)
    const unrelated = { ...agents, other: makeAgent({ id: 'other', workspaceId: 'w2' }) }
    expect(cachedSupervisedWorkers(unrelated, 'root')).toBe(first)
    const changed = { ...unrelated, w2: { ...w2, status: 'idle' as const } }
    const next = cachedSupervisedWorkers(changed, 'root')
    expect(next).not.toBe(first)
    expect(next.find((a) => a.id === 'w2')?.status).toBe('idle')
    expect(cachedSupervisedWorkers({ solo: makeAgent({ id: 'solo' }) }, 'solo')).toBe(
      cachedSupervisedWorkers({ other: makeAgent({ id: 'other' }) }, 'other'),
    )
    expect(summarizeSquadFromWorkers(root, cachedSupervisedWorkers(changed, root.id))).toEqual(
      summarizeSquadFromWorkers(root, supervisedWorkersOf(changed, 'root')),
    )
  })

  it('cachedLatestAgentIdByTitle returns the newest updated agent for a title and caches per agents snapshot', () => {
    const older = makeAgent({ id: 'a-old', title: 'Refactor auth', updatedAt: '2026-12-04T01:00:00Z' })
    const newer = makeAgent({ id: 'a-new', title: 'Refactor auth', updatedAt: '2026-12-04T03:00:00Z' })
    const other = makeAgent({ id: 'a-other', title: 'Fix tests', updatedAt: '2026-12-04T02:00:00Z' })
    const snapshot = { [older.id]: older, [newer.id]: newer, [other.id]: other }

    expect(cachedLatestAgentIdByTitle(snapshot, 'Refactor auth')).toBe('a-new')
    expect(cachedLatestAgentIdByTitle(snapshot, 'Fix tests')).toBe('a-other')
    expect(cachedLatestAgentIdByTitle(snapshot, 'Missing')).toBeUndefined()

    const updatedSnapshot = {
      ...snapshot,
      'a-newest': makeAgent({ id: 'a-newest', title: 'Refactor auth', updatedAt: '2026-12-04T05:00:00Z' }),
    }
    expect(cachedLatestAgentIdByTitle(updatedSnapshot, 'Refactor auth')).toBe('a-newest')
  })
})

describe('mobile shared 1 s ticker', () => {
  afterEach(() => {
    vi.useRealTimers()
    useActive.setState({ foreground: true })
  })

  it('stops while the app is in the background and catches up once on return', () => {
    vi.useFakeTimers()
    const cb = vi.fn()
    const release = subscribeTick(cb)
    vi.advanceTimersByTime(2000)
    expect(cb).toHaveBeenCalledTimes(2)

    useActive.setState({ foreground: false })
    vi.advanceTimersByTime(5000)
    expect(cb).toHaveBeenCalledTimes(2)

    useActive.setState({ foreground: true })
    expect(cb).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(1000)
    expect(cb).toHaveBeenCalledTimes(4)

    release()
    vi.advanceTimersByTime(3000)
    expect(cb).toHaveBeenCalledTimes(4)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not start in the background, and starts when the app comes to the front', () => {
    vi.useFakeTimers()
    useActive.setState({ foreground: false })
    const cb = vi.fn()
    const release = subscribeTick(cb)
    vi.advanceTimersByTime(3000)
    expect(cb).not.toHaveBeenCalled()
    useActive.setState({ foreground: true })
    expect(cb).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1000)
    expect(cb).toHaveBeenCalledTimes(2)
    release()
  })
})

describe('mobile orchestration store adapter', () => {
  const sampleItem: BoardItem = {
    id: 'item-1',
    title: 'Spec',
    kind: 'note',
    summary: 'Spec notes',
    path: 'spec.md',
    createdAt: '2026-12-04T00:00:00Z',
    updatedAt: '2026-12-04T00:00:00Z',
    sizeBytes: 42,
  }

  afterEach(() => {
    vi.mocked(notify).mockReset()
    useActive.setState({ session: null })
    useChat.setState({ drafts: {} })
    closeBoardPreview()
  })

  it('closes boardPreview when deleteBoardItem or clearBoard removes the previewed board item', async () => {
    const request = vi.fn().mockResolvedValue({})
    const upsertBoard = vi.fn()
    useActive.setState({
      session: {
        client: { request },
        upsertBoard,
        store: { getState: () => ({ providers: [], timelines: {}, agents: {} }) },
      } as unknown as Session,
    })

    useMobileOrch.setState({ boardPreview: { boardId: 'b1', item: sampleItem } })
    expect(await deleteBoardItem('b1', 'other-item')).toBe(true)
    expect(useMobileOrch.getState().boardPreview?.item.id).toBe('item-1')

    expect(await deleteBoardItem('b1', 'item-1')).toBe(true)
    expect(useMobileOrch.getState().boardPreview).toBeNull()

    useMobileOrch.setState({ boardPreview: { boardId: 'b1', item: sampleItem } })
    expect(await clearBoard('b2')).toBe(true)
    expect(useMobileOrch.getState().boardPreview?.boardId).toBe('b1')

    expect(await clearBoard('b1')).toBe(true)
    expect(useMobileOrch.getState().boardPreview).toBeNull()
  })

  it('writes formatted worker replies into the main chat draft', () => {
    useActive.setState({
      session: {
        store: {
          getState: () => ({
            providers: [{ id: 'codex', label: 'Codex' }],
            timelines: {},
            agents: {},
          }),
        },
      } as unknown as Session,
    })
    const worker = makeAgent({
      id: 'w1',
      provider: 'codex',
      model: 'gpt-5.4',
      lineage: { label: 'Audit' },
    })

    expect(sendWorkerReplyToMain('root', worker, '   ')).toBe(false)
    expect(notify).toHaveBeenCalledWith('No reply from this worker yet')

    expect(sendWorkerReplyToMain('root', worker, 'Found 2 issues')).toBe(true)
    expect(useChat.getState().drafts.root).toBe('From worker: Audit (gpt-5.4)\n\nFound 2 issues')

    expect(sendWorkerReplyToMain('root', worker, 'Extra check')).toBe(true)
    expect(useChat.getState().drafts.root).toBe(
      'From worker: Audit (gpt-5.4)\n\nExtra check\n\nFrom worker: Audit (gpt-5.4)\n\nFound 2 issues',
    )
  })

  it('defaults removeWorktree to false when applyWorkerChanges omits it and preserves explicit true', async () => {
    const request = vi.fn().mockResolvedValue({ diffStat: { additions: 2, deletions: 1 } })
    useActive.setState({
      session: {
        client: { request },
        store: { getState: () => ({ providers: [], timelines: {}, agents: {} }) },
      } as unknown as Session,
    })
    const worker = makeAgent({ id: 'w-apply' })

    expect(await applyWorkerChanges(worker)).toEqual({ ok: true })
    expect(request).toHaveBeenNthCalledWith(
      1,
      'agent.worker.apply.request',
      { workerId: 'w-apply', removeWorktree: false },
      90_000,
    )

    expect(await applyWorkerChanges(worker, { removeWorktree: true, paths: ['src/a.ts'], overwrite: true })).toEqual({
      ok: true,
    })
    expect(request).toHaveBeenNthCalledWith(
      2,
      'agent.worker.apply.request',
      { workerId: 'w-apply', removeWorktree: true, paths: ['src/a.ts'], overwrite: true },
      90_000,
    )
  })
})
