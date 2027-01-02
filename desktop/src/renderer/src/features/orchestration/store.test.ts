import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Provider } from '@aries/core/model'
import { client, useApp } from '@/store/app'
import { useLayout } from '@/store/layout'
import { useNotice } from '@/store/notice'
import { defaultSettings, updateSettings, useSettings } from '@/store/settings'
import { useConversation } from '../conversation/store'
import { usePages } from '../pages/store'
import {
  applyWorkerChanges,
  cleanupWorker,
  clearBoard,
  closeWorkerView,
  type ConfiguredAgentRole,
  type ContextAttachment,
  currentReviewAgent,
  currentReviewProvider,
  defaultHandoffMode,
  deleteBoardItem,
  dismissAllProblems,
  dismissProblem,
  dispatchMentionedModels,
  globalAttentionSummary,
  openBoardItemPreview,
  openChildView,
  openHandoffDialog,
  openSubagentView,
  openWorkerDiffDialog,
  openWorkersCompare,
  openWorkerView,
  parseRoutePreview,
  pickDefaultCompareWorkers,
  planDelegateSpawns,
  resolveShortcutRole,
  resumeCollaboration,
  setTreeExpanded,
  spawnReviewWorker,
  spawnShortcutReview,
  spawnSideChat,
  submitHandoff,
  toggleCompareWorker,
  updateBoardItem,
  useOrchestration,
  WORKERS_PANEL_ID,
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
      workerState: {
        deliverable: { kind: 'worktree', owner: 'user', actionable: true },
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
      workerState: {
        deliverable: { kind: 'artifacts', owner: 'user', actionable: true },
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
      workerState: {
        deliverable: { kind: 'worktree', owner: 'user', actionable: false },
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

describe('Review changes', () => {
  const agent = makeAgent({ provider: 'work', model: 'sonnet' })
  const current = {
    ...makeProvider('work', 'claude', 'default', ['plan']),
    signedIn: true,
    capabilities: { enforcesReadOnly: true },
  }
  const other = { ...current, id: 'personal' }

  it('only uses the visible main conversation and never falls back to a recent one', () => {
    const view = { kind: 'workspace' as const, workspaceId: 'w1', agentId: agent.id }
    const state = { ...useApp.getState(), view, agents: { [agent.id]: agent, recent: makeAgent({ id: 'recent' }) } }
    expect(currentReviewAgent('w1', state)).toBe(agent)
    expect(currentReviewAgent('w2', state)).toBeUndefined()
    expect(currentReviewAgent('w1', { ...state, drafting: 'w1' })).toBeUndefined()
    expect(currentReviewAgent('w1', { ...state, view: { ...view, agentId: undefined } })).toBeUndefined()
    for (const change of [{ archived: true }, { parentId: 'other' }, { workspaceId: 'w2' }]) {
      const agents = { ...state.agents, [agent.id]: { ...agent, ...change } }
      expect(currentReviewAgent('w1', { ...state, agents })).toBeUndefined()
    }
  })

  it('requires an available read-only provider without changing accounts', () => {
    for (const change of [
      { status: 'unavailable' },
      { enabled: false },
      { capabilities: undefined },
      { capabilities: { enforcesReadOnly: false } },
    ]) {
      expect(currentReviewProvider(agent, [other, { ...current, ...change }], {})).toBeUndefined()
    }
    expect(currentReviewProvider(agent, [other], {})).toBeUndefined()
  })

  it('prefers live login diagnostics and accepts proven usage when the snapshot misses it', () => {
    const signedOut = { ...current, signedIn: false }
    const failed = { ...agent, status: 'error' }
    expect(currentReviewProvider(agent, [current], { work: { text: '', login: { signedIn: false } } })).toBeUndefined()
    expect(currentReviewProvider(failed, [signedOut], { work: { text: '', login: { signedIn: true } } })).toBe(
      signedOut,
    )
    expect(currentReviewProvider(failed, [signedOut], {})).toBeUndefined()
    expect(currentReviewProvider(agent, [signedOut], {})).toBe(signedOut)
  })

  it('sends one-off direct-account reviews with origin and read-only diff context instead of legacy role string', async () => {
    const providers = [other, current]
    expect(currentReviewProvider(agent, providers, {})).toBe(current)
    const request = vi.spyOn(client, 'request').mockResolvedValue({})
    try {
      await spawnReviewWorker(agent, agent.provider, agent.model, undefined, ['app.ts'])
      expect(request).toHaveBeenCalledWith(
        'agent.worker.spawn.request',
        expect.objectContaining({
          parentAgentId: agent.id,
          to: 'work:sonnet',
          origin: 'review',
          isolation: 'shared-readonly',
          context: { mode: 'diff' },
          notifyParent: false,
          prompt: expect.stringContaining('app.ts'),
        }),
        60_000,
      )
      expect(request.mock.calls[0]?.[1]).not.toHaveProperty('role')
    } finally {
      request.mockRestore()
    }
  })

  it('routes shortcut review and /btw through bound roles, ignores legacy sideChatDefault, and guides to Settings → Roles when missing', async () => {
    const prevProviders = useApp.getState().providers
    const prevView = useApp.getState().view
    const prevConfig = usePages.getState().config
    const prevDiagnostics = usePages.getState().diagnostics
    const reviewRole: ConfiguredAgentRole = {
      id: 'role-rev',
      name: 'my-review',
      provider: other.id,
      shortcut: 'review',
      workspace: 'shared',
      context: 'diff',
      notifyParent: false,
      modeId: 'plan',
    }
    const btwRole: ConfiguredAgentRole = {
      id: 'role-btw',
      name: 'my-btw',
      provider: other.id,
      shortcut: 'btw',
      workspace: 'shared',
      context: 'fork',
      notifyParent: false,
      modeId: 'plan',
    }
    const boundProvider: Provider = { ...other, roles: [reviewRole, btwRole] }
    const request = vi.spyOn(client, 'request').mockResolvedValue({
      agent: {
        id: 'w-shortcut',
        workspaceId: 'w1',
        title: 'Worker',
        provider: other.id,
        cwd: '/repo',
        status: 'idle',
        requiresAttention: false,
        pendingPermissions: [],
        createdAt: '2026-12-03T00:00:00Z',
        updatedAt: '2026-12-03T00:00:00Z',
      },
    })

    const spawnCalls = () => request.mock.calls.filter(([type]) => type === 'agent.worker.spawn.request')

    try {
      usePages.setState({ config: { orchestration: { sideChatDefault: { provider: current.id } } }, diagnostics: {} })
      useApp.setState({ providers: [current, boundProvider] })

      await spawnShortcutReview(agent, 'Check error paths', ['src/a.ts'])
      expect(spawnCalls().at(-1)).toEqual([
        'agent.worker.spawn.request',
        {
          parentAgentId: agent.id,
          to: other.id,
          agentRoleId: 'role-rev',
          roleShortcut: 'review',
          label: 'Review · Check error paths',
          prompt: 'Review the current changes.\n\nFocus files:\n- src/a.ts\n\nExtra focus: Check error paths',
        },
        60_000,
      ])

      await spawnSideChat(agent, 'Why is this locked?')
      expect(spawnCalls().at(-1)).toEqual([
        'agent.worker.spawn.request',
        {
          parentAgentId: agent.id,
          to: other.id,
          agentRoleId: 'role-btw',
          roleShortcut: 'btw',
          label: 'Why is this locked?',
          prompt: 'Why is this locked?',
        },
        60_000,
      ])

      await spawnSideChat(agent, 'Direct account question', current.id, 'sonnet')
      expect(spawnCalls().at(-1)).toEqual([
        'agent.worker.spawn.request',
        {
          parentAgentId: agent.id,
          to: 'work:sonnet',
          origin: 'side',
          isolation: 'shared-readonly',
          context: { mode: 'fork' },
          notifyParent: false,
          label: 'Direct account question',
          prompt: 'Direct account question',
        },
        60_000,
      ])

      expect(
        resolveShortcutRole([current, boundProvider], 'review', {
          [other.id]: { text: '', login: { signedIn: false } },
        }).status,
      ).toBe('unavailable')

      request.mockClear()
      useApp.setState({ providers: [current] })
      expect(await spawnSideChat(agent, 'No role bound')).toBeNull()
      expect(spawnCalls()).toEqual([])
      expect(useNotice.getState().notice?.tone).toBe('error')
      useNotice.getState().notice?.action?.run()
      expect(useApp.getState().view).toEqual({ kind: 'page', page: 'settings', params: { tab: 'roles' } })
    } finally {
      closeWorkerView()
      request.mockRestore()
      useApp.setState({ providers: prevProviders, view: prevView })
      usePages.setState({ config: prevConfig, diagnostics: prevDiagnostics })
      useNotice.setState({ notice: null })
    }
  })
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

describe('M3 Meta-Router, multi-target fan-out & compare helpers', () => {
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
    expect(single[0]).not.toHaveProperty('role')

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
    expect(fanout[0]).not.toHaveProperty('role')
    expect(fanout[1]).not.toHaveProperty('role')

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
    expect(autoRouted[0]).not.toHaveProperty('role')
  })

  it('preserves explicitly selected messages, files and notes for manual delegation', () => {
    const attachments: ContextAttachment[] = [
      { kind: 'message', label: 'Codex · Research', text: 'Key conclusion here.' },
      { kind: 'file', path: '/home/boards/root/runs/w-iso/summary.md' },
      { kind: 'board', itemId: 'research' },
    ]
    const [spawn] = planDelegateSpawns({
      parent: makeAgent(),
      prompt: 'Check the research',
      isolation: 'readonly',
      notifyParent: false,
      context: { mode: 'attach', attachments },
      targets: [{ provider: 'codex' }],
    })
    expect(spawn.context).toEqual({ mode: 'attach', attachments })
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

    const before = tree()
    setTreeExpanded('parent-1', false)
    expect(tree()).toBe(before)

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

    const cleared = await dismissAllProblems(['a1', 'a1', 'a2'])
    expect(cleared).toBe(2)
    expect(req).toHaveBeenCalledTimes(2)
    expect(req).toHaveBeenCalledWith('clear_agent_attention', { agentId: 'a1', dismissCollaboration: true })
    expect(useApp.getState().agents.a1?.requiresAttention).toBe(false)
    expect(useNotice.getState().notice?.tone).toBe('info')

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

  it('keeps openWorker and openSub mutually exclusive and closes both cleanly through unified child navigation', () => {
    vi.spyOn(client, 'request').mockResolvedValue({})
    openWorkerView('p1', 'w1')
    expect(useOrchestration.getState().openWorker).toEqual({ parentId: 'p1', workerId: 'w1' })
    expect(useConversation.getState().openSub).toBeNull()

    openSubagentView('p1', 'sub-1')
    expect(useOrchestration.getState().openWorker).toBeNull()
    expect(useConversation.getState().openSub).toEqual({ parentId: 'p1', id: 'sub-1' })

    openChildView({ kind: 'worker', parentId: 'p1', id: 'w2' })
    expect(useOrchestration.getState().openWorker).toEqual({ parentId: 'p1', workerId: 'w2' })
    expect(useConversation.getState().openSub).toBeNull()

    openChildView({ kind: 'native', parentId: 'p1', id: 'sub-2' })
    expect(useOrchestration.getState().openWorker).toBeNull()
    expect(useConversation.getState().openSub).toEqual({ parentId: 'p1', id: 'sub-2' })

    closeWorkerView()
    expect(useOrchestration.getState().openWorker).toBeNull()
    expect(useConversation.getState().openSub).toBeNull()
    expect(useLayout.getState().explorerTabs).not.toContain(WORKERS_PANEL_ID)
  })

  it('defaults to inline docked bar with showCompletedSubtasks, maxVisible=5 (clamped 1..15), asc order, and built-in naming format', () => {
    expect(defaultSettings.orchestrationDisplay).toBe('inline')
    expect(defaultSettings.showCompletedSubtasks).toBe(true)
    expect(defaultSettings.sidebarTreeMaxVisible).toBe(5)
    expect(defaultSettings.subtaskSortOrder).toBe('asc')
    expect(defaultSettings.subtaskNameFormat).toBe('#{n} {role} · {title}')
    expect(useSettings.getState().orchestrationDisplay).toBe('inline')
    expect(useSettings.getState().showCompletedSubtasks).toBe(true)
    expect(useSettings.getState().sidebarTreeMaxVisible).toBe(5)
    expect(useSettings.getState().subtaskSortOrder).toBe('asc')
    expect(useSettings.getState().subtaskNameFormat).toBe('#{n} {role} · {title}')

    updateSettings({ showCompletedSubtasks: false, sidebarTreeMaxVisible: 25, subtaskSortOrder: 'desc' })
    expect(useSettings.getState().showCompletedSubtasks).toBe(false)
    expect(useSettings.getState().sidebarTreeMaxVisible).toBe(15)
    expect(useSettings.getState().subtaskSortOrder).toBe('desc')
    updateSettings({
      showCompletedSubtasks: defaultSettings.showCompletedSubtasks,
      sidebarTreeMaxVisible: defaultSettings.sidebarTreeMaxVisible,
      subtaskSortOrder: defaultSettings.subtaskSortOrder,
    })
    expect(useSettings.getState().showCompletedSubtasks).toBe(true)
    expect(useSettings.getState().sidebarTreeMaxVisible).toBe(5)
    expect(useSettings.getState().subtaskSortOrder).toBe('asc')
  })

  it('bridges Desktop UI side effects for cleanupWorker, board mutations, applyWorkerChanges, and handoff', async () => {
    const parent = makeAgent({ id: 'p1', cwd: '/repo', workspaceId: 'w1' })
    const worker = makeAgent({ id: 'w-clean', parentId: 'p1', cwd: '/repo/wt' })
    const req = vi.spyOn(client, 'request').mockImplementation(async (type, body) => {
      if (type === 'agent.worker.apply.request') return { diffStat: { additions: 3, deletions: 1 } }
      if (type === 'agent.board.update.request') {
        return {
          item: {
            id: 'item-1',
            kind: 'note',
            title: 'Updated title',
            path: 'notes/item-1.md',
            createdAt: '2026-12-03T00:00:00Z',
            updatedAt: '2026-12-03T02:00:00Z',
          },
        }
      }
      if (type === 'agent.handoff.prepare.request') return { brief: 'Prepared summary' }
      if (type === 'agent.handoff.request') {
        return {
          agent: {
            id: 'a-new',
            workspaceId: 'w1',
            title: 'Handed off',
            provider: String((body as { provider?: string }).provider ?? 'codex'),
            cwd: '/repo',
            status: 'idle',
            requiresAttention: false,
            pendingPermissions: [],
            createdAt: '2026-12-03T00:00:00Z',
            updatedAt: '2026-12-03T00:00:00Z',
          },
        }
      }
      return {}
    })

    useApp.setState({ agents: { p1: parent, 'w-clean': worker } })
    const applied = await applyWorkerChanges(worker, false, ['src/a.ts'], true)
    expect(applied).toEqual({ ok: true })
    expect(req).toHaveBeenCalledWith(
      'agent.worker.apply.request',
      { workerId: 'w-clean', removeWorktree: false, paths: ['src/a.ts'], overwrite: true },
      90_000,
    )

    openWorkerView('p1', 'w-clean')
    openWorkerDiffDialog(worker)
    openWorkersCompare('p1', ['w-clean', 'w-other'])
    expect(await cleanupWorker('w-clean')).toBe(true)
    expect(useOrchestration.getState().openWorker).toBeNull()
    expect(useOrchestration.getState().workerDiffDialog).toBeNull()
    expect(useOrchestration.getState().compareDialog).toEqual({ parentId: 'p1', workerIds: ['w-other'] })

    const note = {
      id: 'item-1',
      kind: 'note' as const,
      title: 'Original',
      summary: 'Initial note',
      path: 'notes/item-1.md',
      createdAt: '2026-12-03T00:00:00Z',
      updatedAt: '2026-12-03T01:00:00Z',
    }
    openBoardItemPreview('p1', note)
    await updateBoardItem('p1', 'item-1', { title: 'Updated title', content: 'body' })
    expect(useOrchestration.getState().boardPreview?.item.title).toBe('Updated title')

    await deleteBoardItem('p1', 'item-1')
    expect(useOrchestration.getState().boardPreview).toBeNull()

    openBoardItemPreview('p1', note)
    await clearBoard('p1')
    expect(useOrchestration.getState().boardPreview).toBeNull()

    openHandoffDialog(parent, 'codex', 'gpt-5', 'new_conversation')
    await Promise.resolve()
    await Promise.resolve()
    expect(useOrchestration.getState().handoff?.loading).toBe(false)
    expect(useOrchestration.getState().handoff?.brief).toBe('Prepared summary')
    expect(useOrchestration.getState().handoff?.agentHost).toBeNull()
    expect(await submitHandoff()).toBe(true)
    expect(useOrchestration.getState().handoff).toBeNull()
    expect(useApp.getState().view).toEqual({ kind: 'workspace', workspaceId: 'w1', agentId: 'a-new' })

    openHandoffDialog(parent, 'claude', 'claude-opus-5-6', 'in_place', '## Goal\nMove to mini', 'host_mini')
    expect(useOrchestration.getState().handoff?.agentHost).toBe('host_mini')
    expect(await submitHandoff()).toBe(true)
    expect(req).toHaveBeenCalledWith(
      'agent.handoff.request',
      expect.objectContaining({
        agentId: parent.id,
        provider: 'claude',
        agentHost: 'host_mini',
        model: 'claude-opus-5-6',
        mode: 'in_place',
      }),
      60_000,
    )
    expect(await applyWorkerChanges(worker, { removeWorktree: true, paths: ['src/b.ts'] })).toEqual({ ok: true })
    expect(req).toHaveBeenCalledWith(
      'agent.worker.apply.request',
      { workerId: 'w-clean', removeWorktree: true, paths: ['src/b.ts'] },
      90_000,
    )
  })

  it('resolves desktop defaultPermission for cross-provider mentions, preserves same-provider mode, and keeps saved roles untouched', async () => {
    const role = {
      id: 'r-1',
      name: 'reviewer',
      provider: 'codex',
      model: 'o4-mini',
      modeId: 'auto-review',
    }
    const prevProviders = useApp.getState().providers
    const prevAgents = useApp.getState().agents
    const prevPerm = useSettings.getState().defaultPermission
    const parent = makeAgent({ id: 'p-mention', provider: 'claude', modeId: 'plan' })
    const providers: Provider[] = [
      {
        ...makeProvider('claude', 'claude', 'auto', ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']),
        models: [
          { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', description: '', isDefault: true, thinking: [] },
          { id: 'claude-opus-4-6', label: 'Opus 4.6', description: '', isDefault: false, thinking: [] },
        ],
      },
      {
        ...makeProvider('codex', 'codex', 'auto', ['auto', 'read-only', 'plan', 'auto-review', 'full-access']),
        models: [
          { id: 'gpt-5.4', label: 'GPT-5.4', description: '', isDefault: true, thinking: [] },
          { id: 'o4-mini', label: 'o4-mini', description: '', isDefault: false, thinking: [] },
        ],
        roles: [role],
      },
    ]
    let seq = 0
    const req = vi.spyOn(client, 'request').mockImplementation(async (_type, body) => ({
      agent: {
        id: `w-${++seq}`,
        workspaceId: 'w1',
        title: 'Worker',
        provider: String((body as { to?: string }).to ?? 'codex'),
        cwd: '/repo',
        status: 'idle',
        requiresAttention: false,
        pendingPermissions: [],
        createdAt: '2026-12-03T00:00:00Z',
        updatedAt: '2026-12-03T00:00:00Z',
      },
    }))

    useApp.setState({ providers })
    updateSettings({ defaultPermission: 'ask' })
    try {
      await dispatchMentionedModels(
        parent,
        [
          { provider: 'claude', model: 'claude-opus-4-6' },
          { provider: 'codex' },
          { provider: 'codex', role, model: role.model },
        ],
        'Check auth changes',
      )
      expect(req).toHaveBeenCalledTimes(3)
      expect(req.mock.calls[0][1]).toMatchObject({ to: 'claude', model: 'claude-opus-4-6', modeId: 'plan' })
      expect(req.mock.calls[1][1]).toMatchObject({ to: 'codex', modeId: 'read-only' })
      expect(req.mock.calls[2][1]).toMatchObject({ to: 'codex', agentRoleId: 'r-1' })
      expect(req.mock.calls[2][1]).not.toHaveProperty('modeId')
    } finally {
      useApp.setState({ providers: prevProviders, agents: prevAgents })
      updateSettings({ defaultPermission: prevPerm })
    }
  })
})
