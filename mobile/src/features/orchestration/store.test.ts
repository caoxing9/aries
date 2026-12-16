import { afterEach, describe, expect, it, vi } from 'vitest'
import { globalAttentionCount, globalAttentionSummary } from '@aries/core/attention'
import { type Agent, type Provider, supervisedWorkersOf } from '@aries/core/model'
import { rowStatus } from '@aries/core/sidebar'
import type { Item } from '@aries/core/timeline'
import { useActive } from '@/lib/app'
import { formatElapsed, subscribeTick, workerActivitySummary } from './activity'
import {
  cachedAttentionCount,
  cachedBubbledPending,
  cachedDeliveryCandidates,
  cachedLatestAgentIdByTitle,
  cachedSupervisedWorkers,
  cachedWorkspaceAgents,
  conciseReplyExcerpt,
  defaultOtherProvider,
  formatBytes,
  formatOrchStats,
  indexSupervisedWorkers,
  matchDeliveredWorker,
  parseDeliveryHeadline,
  parseDeliveryMessage,
  planWorkerSpawns,
  resolveSelectiveApplyPaths,
  resolveWorkerPrimaryAction,
  rowStatusFromWorkers,
  sortWorkersForDisplay,
  summarizeConversationSquad,
  summarizeSquadFromWorkers,
} from './helpers'

// The app's foreground state alone (no native modules): what the shared 1 s ticker listens to.
vi.mock('@/lib/app', async () => {
  const { create } = await import('zustand')
  return { useActive: create(() => ({ session: null, onScreen: null, foreground: true })) }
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

const makeProvider = (id: string, family: string, signedIn = true, enabled = true): Provider => ({
  id,
  family,
  label: id.toUpperCase(),
  status: enabled ? 'ready' : 'unavailable',
  enabled,
  signedIn,
  models: [{ id: `${id}-default`, label: `${id} default`, description: '', isDefault: true, thinking: [] }],
  modes: [],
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
    // Parent list row bubbles child waiting-approval status when `agents` is passed.
    expect(rowStatus(parent, agents)).toBe('needs-you')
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

    const squad = summarizeConversationSquad(parent, agents)
    const indexed = indexSupervisedWorkers(agents)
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

    // Plain single-agent conversation returns empty squad and zero providers.
    const solo = makeAgent({ id: 'solo', provider: 'claude' })
    const soloSquad = summarizeConversationSquad(solo, { solo })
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
    expect(summarizeSquadFromWorkers(root, indexed.get('root') ?? [])).toEqual(summarizeConversationSquad(root, agents))
    // Grandchild waiting approval bubbles up to the root list row.
    expect(rowStatusFromWorkers(root, indexed.get('root') ?? [])).toBe('needs-you')
    expect(cachedAttentionCount(agents)).toBe(globalAttentionCount(agents))
    // Cached bubbled pending reflects fresh permission details when agents map updates.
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
    // Workspace agents cache reuses a single array reference across unrelated agent updates.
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
    })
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
    })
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
    })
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
    // Follow-up turn boundary: never bleed prior-turn tools or replies while the new turn is starting.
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

describe('mobile worker spawn planning, delivery parsing, and worker matching', () => {
  const providers: Provider[] = [
    makeProvider('claude', 'claude', true),
    makeProvider('codex', 'codex', true),
    makeProvider('custom-alt', 'grok', false),
  ]

  it('picks a signed-in alternative provider dynamically without hardcoded vendors', () => {
    expect(defaultOtherProvider(providers, 'claude')).toEqual({ provider: 'codex', model: 'codex-default' })
    expect(defaultOtherProvider(providers, 'codex')).toEqual({ provider: 'claude', model: 'claude-default' })
  })

  it('builds explicit single, multi-target fan-out, and reviewer spawn payloads', () => {
    const parent = makeAgent({ id: 'root-9', provider: 'claude' })

    const fanout = planWorkerSpawns({
      parent,
      prompt: 'Write competing drafts',
      label: 'Draft',
      isolation: 'isolated',
      notifyParent: true,
      context: { mode: 'brief' },
      targets: [{ provider: 'codex', model: 'codex-default', modeId: 'auto' }, { provider: 'custom-alt' }],
      providers,
      groupIdSeed: 'm4seed',
    })
    expect(fanout).toHaveLength(2)
    expect(fanout[0]).toMatchObject({
      parentAgentId: 'root-9',
      to: 'codex:codex-default',
      isolation: 'isolated',
      modeId: 'auto',
      wakeGroupId: 'grp-m4seed',
      notifyParent: true,
      label: 'Draft · CODEX',
    })
    expect(fanout[1]).toMatchObject({
      to: 'custom-alt',
      wakeGroupId: 'grp-m4seed',
      label: 'Draft · CUSTOM-ALT',
    })

    const reviewer = planWorkerSpawns({
      parent,
      prompt: 'Review uncommitted diff',
      role: 'reviewer',
      isolation: 'isolated',
      notifyParent: false,
      context: { mode: 'diff', includeDiff: true },
      targets: [{ provider: 'codex' }],
      providers,
    })
    expect(reviewer[0].isolation).toBe('shared-readonly')
    expect(reviewer[0].context).toEqual({ mode: 'diff', includeDiff: true })
  })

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

  it('parses single and coalesced delivery messages, matches live workers, and cleans reply excerpts', () => {
    expect(parseDeliveryHeadline('Worker result: Tests (codex, completed)')).toEqual({
      kind: 'single',
      label: 'Tests',
      provider: 'codex',
      status: 'completed',
    })
    expect(parseDeliveryHeadline('Worker result: Fix (auth) (codex/gpt-5.4, failed)')).toEqual({
      kind: 'single',
      label: 'Fix (auth)',
      provider: 'codex',
      model: 'gpt-5.4',
      status: 'failed',
    })
    expect(parseDeliveryHeadline('Coalesced results from 2 workers')).toEqual({
      kind: 'multi',
      count: 2,
    })

    const multiText = [
      'Coalesced results from 2 workers',
      '- Concurrency audit (codex/gpt-5.4) · completed',
      '- Retry check (gemini) · canceled',
    ].join('\n')
    const parsedMulti = parseDeliveryMessage(multiText)
    expect(parsedMulti).toEqual({
      kind: 'multi',
      count: 2,
      entries: [
        { label: 'Concurrency audit', provider: 'codex', model: 'gpt-5.4', status: 'completed' },
        { label: 'Retry check', provider: 'gemini', model: undefined, status: 'canceled' },
      ],
      extraText: '',
    })

    const uniqueWorkers = [
      makeAgent({
        id: 'w-codex',
        provider: 'codex',
        model: 'gpt-5.4',
        updatedAt: '2026-12-04T02:00:00Z',
        lineage: { label: 'Concurrency audit' },
      }),
      makeAgent({
        id: 'w-gemini',
        provider: 'gemini',
        updatedAt: '2026-12-04T02:00:00Z',
        lineage: { label: 'Retry check' },
      }),
    ]
    expect(matchDeliveredWorker(parsedMulti.entries[0], uniqueWorkers)?.id).toBe('w-codex')
    expect(matchDeliveredWorker(parsedMulti.entries[1], uniqueWorkers)?.id).toBe('w-gemini')
    // Provider or model mismatch must never cross-link to a different worker.
    expect(
      matchDeliveredWorker({ label: 'Concurrency audit', provider: 'codex', model: 'other-model' }, uniqueWorkers),
    ).toBeUndefined()
    expect(matchDeliveredWorker({ label: 'Concurrency audit', provider: 'claude' }, uniqueWorkers)).toBeUndefined()
    // Ambiguous repeated-label workers remain safely unlinked.
    const duplicateWorkers = [
      ...uniqueWorkers,
      makeAgent({
        id: 'w-codex-older',
        provider: 'codex',
        model: 'gpt-5.4',
        updatedAt: '2026-12-04T01:00:00Z',
        lineage: { label: 'Concurrency audit' },
      }),
    ]
    expect(matchDeliveredWorker(parsedMulti.entries[0], duplicateWorkers)).toBeUndefined()
    // Archived predecessor + newer worker with same label/provider/model must never link historical delivery to the newer worker.
    const archivedAndNewer = [
      makeAgent({
        id: 'w-archived',
        provider: 'codex',
        model: 'gpt-5.4',
        archived: true,
        createdAt: '2026-12-04T01:00:00Z',
        lineage: { label: 'Concurrency audit' },
      }),
      makeAgent({
        id: 'w-newer',
        provider: 'codex',
        model: 'gpt-5.4',
        archived: false,
        createdAt: '2026-12-04T03:00:00Z',
        lineage: { label: 'Concurrency audit' },
      }),
    ]
    expect(matchDeliveredWorker(parsedMulti.entries[0], archivedAndNewer, '2026-12-04T02:00:00Z')).toBeUndefined()
    // Even without the archived record, a worker created after the delivery timestamp cannot match it.
    expect(matchDeliveredWorker(parsedMulti.entries[0], [archivedAndNewer[1]], '2026-12-04T02:00:00Z')).toBeUndefined()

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
    // Another conversation changing: the same workers, the same array (no re-render downstream).
    const unrelated = { ...agents, other: makeAgent({ id: 'other', workspaceId: 'w2' }) }
    expect(cachedSupervisedWorkers(unrelated, 'root')).toBe(first)
    // One of its workers changing: a fresh array with the fresh worker.
    const changed = { ...unrelated, w2: { ...w2, status: 'idle' as const } }
    const next = cachedSupervisedWorkers(changed, 'root')
    expect(next).not.toBe(first)
    expect(next.find((a) => a.id === 'w2')?.status).toBe('idle')
    // No workers: one shared empty array.
    expect(cachedSupervisedWorkers({ solo: makeAgent({ id: 'solo' }) }, 'solo')).toBe(
      cachedSupervisedWorkers({ other: makeAgent({ id: 'other' }) }, 'other'),
    )
    expect(summarizeConversationSquad(root, changed)).toEqual(
      summarizeSquadFromWorkers(root, supervisedWorkersOf(changed, 'root')),
    )
  })

  it('keeps archived predecessors among delivery candidates so historical cards never cross-link', () => {
    const archived = worker({
      id: 'w-archived',
      archived: true,
      createdAt: '2026-12-04T01:00:00Z',
      lineage: { parentAgentId: 'root', visibility: 'supervised', role: 'worker', label: 'Concurrency audit' },
    })
    const newer = worker({
      id: 'w-newer',
      createdAt: '2026-12-04T01:30:00Z',
      lineage: { parentAgentId: 'root', visibility: 'supervised', role: 'worker', label: 'Concurrency audit' },
    })
    const promoted = worker({
      id: 'promoted',
      lineage: { parentAgentId: 'root', visibility: 'promoted', role: 'worker', label: 'Concurrency audit' },
    })
    const elsewhere = worker({ id: 'elsewhere', parentId: 'other-root', lineage: { parentAgentId: 'other-root' } })
    const agents = { root, archived, newer, promoted, elsewhere }

    const candidates = cachedDeliveryCandidates(agents, 'root')
    // Same set as the row's former full scan: supervised direct children, archived included.
    const scanned = Object.values(agents).filter(
      (a) =>
        !!a.parentId &&
        a.lineage?.visibility !== 'promoted' &&
        (a.parentId === 'root' || a.lineage?.parentAgentId === 'root'),
    )
    expect(candidates.map((a) => a.id).sort()).toEqual(scanned.map((a) => a.id).sort())
    expect(candidates.map((a) => a.id)).toContain('w-archived')
    // Reference-stable across unrelated updates (the next snapshot of the same children).
    expect(cachedDeliveryCandidates({ ...agents, x: makeAgent({ id: 'x' }) }, 'root')).toBe(candidates)
    expect(
      matchDeliveredWorker({ label: 'Concurrency audit', provider: 'codex' }, candidates, '2026-12-04T02:00:00Z'),
    ).toBeUndefined()
    // Without the archived one, the newer worker alone matches.
    const withoutArchived = { root, newer, promoted, elsewhere }
    expect(
      matchDeliveredWorker(
        { label: 'Concurrency audit', provider: 'codex' },
        cachedDeliveryCandidates(withoutArchived, 'root'),
        '2026-12-04T02:00:00Z',
      )?.id,
    ).toBe('w-newer')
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
    // An immediate tick on return, then every second again.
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
