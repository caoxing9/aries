import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Provider } from '@aries/core/model'
import { client, useApp } from '@/store/app'
import { useNotice } from '@/store/notice'
import {
  buildForwardAttachments,
  defaultHandoffMode,
  defaultWorktreeMode,
  dismissAllProblems,
  dismissProblem,
  globalAttentionSummary,
  modeRank,
  parseRoutePreview,
  pickDefaultCompareWorkers,
  planDelegateSpawns,
  resumeCollaboration,
  setTreeExpanded,
  toggleCompareWorker,
  useOrchestration,
} from './store'
import { resolveWorkerDiffApplyPaths } from './WorkerDiffDialog'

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
    const readyIsoWorker = makeAgent({
      id: 'w-iso-done',
      parentId: 'p1',
      provider: 'claude',
      status: 'idle',
      updatedAt: '2026-12-03T00:30:00Z',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        isolation: 'isolated-dir',
        runDir: '/boards/p1/runs/w-iso-done',
        artifacts: [{ relativePath: 'notes.md', sizeBytes: 120, modifiedAt: '2026-12-03T00:30:00Z' }],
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
      'w-iso-done': readyIsoWorker,
      'w-applied': appliedWorker,
      'top-done': finishedTop,
      arch: archived,
    })

    expect(summary.decisions).toHaveLength(1)
    expect(summary.decisions[0].agent.id).toBe('w-ask')
    expect(summary.decisions[0].parent?.id).toBe('p1')
    expect(summary.problems.map((a) => a.id)).toEqual(['p1'])
    expect(summary.readyWorkers.map((a) => a.id)).toEqual(['w-iso-done', 'w-done'])
    expect(summary.total).toBe(summary.decisions.length + summary.problems.length + summary.readyWorkers.length)
  })
})

const makeProvider = (id: string, family: string, defaultMode: string, modeIds: string[]): Provider => ({
  id,
  family,
  label: id,
  status: 'ready',
  enabled: true,
  models: [],
  defaultMode,
  modes: modeIds.map((m) => ({ id: m, label: m, description: '' })),
})

describe('cross-provider permission inheritance helpers', () => {
  const providers: Provider[] = [
    makeProvider('claude', 'claude', 'auto', ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']),
    makeProvider('codex', 'codex', 'auto', ['auto', 'read-only', 'plan', 'auto-review', 'full-access']),
    makeProvider('antigravity', 'antigravity', 'default', [
      'default',
      'acceptEdits',
      'plan',
      'auto',
      'bypassPermissions',
    ]),
    makeProvider('grok', 'grok', 'auto', ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']),
    makeProvider('gemini', 'gemini', 'default', ['default', 'autoEdit', 'plan', 'yolo']),
  ]

  it('never drops worktree workers below rank 2 when delegating from Always Ask providers', () => {
    const agyDefault = makeAgent({ provider: 'antigravity', modeId: 'default' })
    expect(modeRank('antigravity', 'default')).toBe(1)
    expect(defaultWorktreeMode(agyDefault, providers[1], providers)).toBe('auto')
    expect(defaultWorktreeMode(agyDefault, providers[0], providers)).toBe('acceptEdits')
    expect(defaultWorktreeMode(agyDefault, providers[4], providers)).toBe('autoEdit')

    const claudeBypass = makeAgent({ provider: 'claude', modeId: 'bypassPermissions' })
    expect(defaultWorktreeMode(claudeBypass, providers[1], providers)).toBe('full-access')
    expect(defaultWorktreeMode(claudeBypass, providers[4], providers)).toBe('yolo')
  })

  it('preserves permission tiers across handoff instead of resetting to default', () => {
    const claudeAuto = makeAgent({ provider: 'claude', modeId: 'auto' })
    expect(defaultHandoffMode(claudeAuto, providers[2], 'in_place', providers)).toBe('auto')
    expect(defaultHandoffMode(claudeAuto, providers[1], 'in_place', providers)).toBe('auto-review')
    expect(defaultHandoffMode(claudeAuto, providers[4], 'in_place', providers)).toBe('autoEdit')

    const codexDefault = makeAgent({ provider: 'codex', modeId: 'auto' })
    expect(defaultHandoffMode(codexDefault, providers[2], 'in_place', providers)).toBe('acceptEdits')

    const claudePlan = makeAgent({ provider: 'claude', modeId: 'plan' })
    expect(defaultHandoffMode(claudePlan, providers[1], 'in_place', providers)).toBe('read-only')
    expect(defaultHandoffMode(claudePlan, providers[1], 'new_conversation', providers)).toBe('auto')
  })

  it('always passes explicit selected paths in WorkerDiffDialog even when all displayed files are checked', () => {
    const displayed = [{ path: 'a.ts' }, { path: 'b.ts' }, { path: 'c.ts' }]
    expect(resolveWorkerDiffApplyPaths(displayed, new Set(['a.ts', 'b.ts', 'c.ts']))).toEqual(['a.ts', 'b.ts', 'c.ts'])
    expect(resolveWorkerDiffApplyPaths(displayed, new Set(['b.ts']))).toEqual(['b.ts'])
    expect(resolveWorkerDiffApplyPaths(displayed, new Set())).toEqual([])
  })
})

describe('M3 Meta-Router, multi-target fan-out, forward & compare helpers', () => {
  const providers: Provider[] = [
    makeProvider('claude', 'claude', 'auto', ['default', 'acceptEdits', 'auto']),
    makeProvider('codex', 'codex', 'auto', ['auto', 'read-only']),
    makeProvider('work-grok', 'grok', 'auto', ['default', 'acceptEdits', 'auto']),
  ]

  it('parses Meta-Router route previews with candidates, quota percentages, and fallback flag', () => {
    const parsed = parseRoutePreview({
      provider: 'codex',
      family: 'codex',
      label: 'Codex',
      model: 'gpt-5.4',
      reason: 'different_family · highest remaining quota (82%)',
      usedFallback: false,
      candidates: [
        {
          provider: 'claude',
          family: 'claude',
          label: 'Claude',
          signedIn: true,
          eligible: false,
          excludedReason: 'same family as caller',
        },
        {
          provider: 'codex',
          family: 'codex',
          label: 'Codex',
          model: 'gpt-5.4',
          signedIn: true,
          remainingQuotaPct: 82,
          eligible: true,
        },
      ],
    })
    expect(parsed).toMatchObject({
      provider: 'codex',
      family: 'codex',
      model: 'gpt-5.4',
      reason: 'different_family · highest remaining quota (82%)',
      usedFallback: false,
    })
    expect(parsed?.candidates).toHaveLength(2)
    expect(parsed?.candidates[1].remainingQuotaPct).toBe(82)
    expect(parseRoutePreview({})).toBeNull()
  })

  it('plans single-target, multi-target fan-out (shared wakeGroupId), and auto-route spawns', () => {
    const parent = makeAgent({ id: 'root-1', provider: 'claude' })

    const single = planDelegateSpawns({
      parent,
      prompt: 'Analyze tradeoffs',
      isolation: 'readonly',
      notifyParent: false,
      context: { mode: 'attach', attachments: [{ kind: 'message', text: 'Draft 1', label: 'Claude' }] },
      targets: [{ provider: 'codex', model: 'gpt-5.4', modeId: 'auto' }],
      providers,
    })
    expect(single).toHaveLength(1)
    expect(single[0]).toMatchObject({
      parentAgentId: 'root-1',
      to: 'codex:gpt-5.4',
      isolation: 'shared-readonly',
      notifyParent: false,
      context: { mode: 'attach', attachments: [{ kind: 'message', text: 'Draft 1', label: 'Claude' }] },
    })
    expect(single[0].wakeGroupId).toBeUndefined()
    expect(single[0].modeId).toBeUndefined()

    const fanout = planDelegateSpawns({
      parent,
      prompt: 'Write competing proposals',
      label: 'Proposal',
      isolation: 'isolated',
      notifyParent: true,
      context: { mode: 'clean' },
      targets: [
        { provider: 'codex', model: 'gpt-5.4', modeId: 'auto' },
        { provider: 'work-grok', model: 'grok-3', modeId: 'acceptEdits' },
      ],
      providers,
      groupIdSeed: 'seed123',
    })
    expect(fanout).toHaveLength(2)
    expect(fanout[0].wakeGroupId).toBe('grp-seed123')
    expect(fanout[1].wakeGroupId).toBe('grp-seed123')
    expect(fanout[0].label).toBe('Proposal · codex')
    expect(fanout[1].label).toBe('Proposal · work-grok')
    expect(fanout[0].isolation).toBe('isolated')
    expect(fanout[1].modeId).toBe('acceptEdits')

    const autoRouted = planDelegateSpawns({
      parent,
      prompt: 'Second opinion',
      isolation: 'readonly',
      notifyParent: false,
      context: { mode: 'brief' },
      route: { strategy: 'different_family', preferQuota: true },
      providers,
    })
    expect(autoRouted).toHaveLength(1)
    expect(autoRouted[0].to).toBeUndefined()
    expect(autoRouted[0].route).toEqual({ strategy: 'different_family', preferQuota: true })
    expect(autoRouted[0].context).toEqual({ mode: 'brief' })
  })

  it('builds forward attachments from reply and isolated-dir artifacts (capped at 4)', () => {
    const worker = makeAgent({
      id: 'w-iso',
      provider: 'codex',
      title: 'Market research',
      lineage: {
        isolation: 'isolated-dir',
        runDir: '/home/boards/root/runs/w-iso/',
        label: 'Research',
        artifacts: [
          { relativePath: 'summary.md', sizeBytes: 100, modifiedAt: '' },
          { relativePath: 'table.csv', sizeBytes: 200, modifiedAt: '' },
          { relativePath: 'a.md', sizeBytes: 10, modifiedAt: '' },
          { relativePath: 'b.md', sizeBytes: 10, modifiedAt: '' },
          { relativePath: 'c.md', sizeBytes: 10, modifiedAt: '' },
        ],
      },
    })
    const atts = buildForwardAttachments(worker, 'Key conclusion here.', 'Codex')
    expect(atts).toHaveLength(5)
    expect(atts[0]).toEqual({ kind: 'message', label: 'Codex · Research', text: 'Key conclusion here.' })
    expect(atts[1]).toEqual({ kind: 'file', path: '/home/boards/root/runs/w-iso/summary.md' })
    expect(atts[4]).toEqual({ kind: 'file', path: '/home/boards/root/runs/w-iso/b.md' })
  })

  it('selects default compare workers preferring latest parallel cohort and toggles within 1..3 columns', () => {
    const w1 = makeAgent({ id: 'w1', createdAt: '2026-12-04T00:01:00Z' })
    const w2 = makeAgent({ id: 'w2', createdAt: '2026-12-04T00:02:00Z' })
    const w3 = makeAgent({
      id: 'w3',
      createdAt: '2026-12-04T00:03:00Z',
      lineage: { wakeGroupId: 'grp-a' },
    })
    const w4 = makeAgent({
      id: 'w4',
      createdAt: '2026-12-04T00:04:00Z',
      lineage: { wakeGroupId: 'grp-a' },
    })
    expect(pickDefaultCompareWorkers([w1, w2])).toEqual(['w1', 'w2'])
    expect(pickDefaultCompareWorkers([w1, w2, w3, w4])).toEqual(['w3', 'w4'])

    const plain4 = makeAgent({ id: 'w4-plain', createdAt: '2026-12-04T00:04:00Z' })
    expect(pickDefaultCompareWorkers([w1, w2, w3, plain4])).toEqual(['w2', 'w3', 'w4-plain'])

    expect(toggleCompareWorker(['w1'], 'w1')).toEqual(['w1'])
    expect(toggleCompareWorker(['w1', 'w2'], 'w1')).toEqual(['w2'])
    expect(toggleCompareWorker(['w1', 'w2'], 'w3')).toEqual(['w1', 'w2', 'w3'])
    expect(toggleCompareWorker(['w1', 'w2', 'w3'], 'w4')).toEqual(['w2', 'w3', 'w4'])
  })

  it('keeps a subtask tree folded by hand outside its row, which a folded folder unmounts', () => {
    const tree = () => useOrchestration.getState().treeExpanded
    expect(tree()).toEqual({})

    setTreeExpanded('parent-1', false)
    setTreeExpanded('parent-2', true)
    expect(tree()).toEqual({ 'parent-1': false, 'parent-2': true })

    // Unchanged: the same object, so nothing subscribed to it renders again.
    const before = tree()
    setTreeExpanded('parent-1', false)
    expect(tree()).toBe(before)

    // Left to the default again (open while a subtask needs attention).
    setTreeExpanded('parent-1', null)
    expect(tree()).toEqual({ 'parent-2': true })
    setTreeExpanded('parent-2', null)
    expect(tree()).toEqual({})
  })
})

describe('dismissProblem & dismissAllProblems', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    useNotice.setState({ notice: null })
  })

  it('deduplicates ids, guards concurrent dismiss/resume races, and shows a single toast on batch success or error', async () => {
    const req = vi.spyOn(client, 'request').mockImplementation(async (_type, body) => ({
      agent: {
        id: (body as { agentId: string }).agentId,
        workspaceId: 'w1',
        title: 'Task',
        provider: 'claude',
        cwd: '/repo',
        status: 'idle',
        requiresAttention: false,
        collaborationStopped: false,
        pendingPermissions: [],
        createdAt: '2026-12-03T00:00:00Z',
        updatedAt: '2026-12-03T00:00:00Z',
      },
    }))

    // Duplicate IDs are deduplicated and a single success toast is emitted.
    const cleared = await dismissAllProblems(['a1', 'a1', 'a2'])
    expect(cleared).toBe(2)
    expect(req).toHaveBeenCalledTimes(2)
    expect(req).toHaveBeenCalledWith('clear_agent_attention', { agentId: 'a1', dismissCollaboration: true })
    expect(useApp.getState().agents.a1?.requiresAttention).toBe(false)
    expect(useNotice.getState().notice?.tone).toBe('info')

    // Partial failure emits a single error toast (never an N-toast storm or conflicting success toast).
    req.mockReset()
    let calls = 0
    req.mockImplementation(async (_type, body) => {
      calls++
      if ((body as { agentId: string }).agentId === 'bad-2') throw new Error('offline')
      return {
        agent: {
          id: (body as { agentId: string }).agentId,
          workspaceId: 'w1',
          title: 'Ok',
          provider: 'claude',
          cwd: '/repo',
          status: 'idle',
          requiresAttention: false,
          pendingPermissions: [],
          createdAt: '',
          updatedAt: '',
        },
      }
    })
    const notifySpy = vi.spyOn(useNotice, 'setState')
    const partial = await dismissAllProblems(['ok-1', 'bad-2', 'ok-3'])
    expect(partial).toBe(2)
    expect(calls).toBe(3)
    expect(notifySpy).toHaveBeenCalledTimes(1)
    expect(useNotice.getState().notice?.tone).toBe('error')

    // Concurrent dismiss + resume on the same agentId cannot send competing RPCs.
    req.mockReset()
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    req.mockImplementation(async () => {
      await gate
      return {}
    })
    const first = dismissProblem('race-1')
    const blockedResume = await resumeCollaboration('race-1')
    const blockedDismiss = await dismissProblem('race-1')
    expect(blockedResume).toBe(false)
    expect(blockedDismiss).toBe(false)
    expect(req).toHaveBeenCalledTimes(1)
    release()
    expect(await first).toBe(true)
  })
})
