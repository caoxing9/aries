import { describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import type { Agent, BoardItem, CollabBoard, Provider } from './model'
import {
  buildShortcutReviewPrompt,
  type ConfiguredAgentRole,
  type ContextAttachment,
  createOrchestrationActions,
  defaultHandoffMode,
  defaultOtherProvider,
  describeRolePermissions,
  findShortcutRole,
  modeForRank,
  modeRank,
  type OrchestrationDeps,
  parseOrchestrationLimitInput,
  parseRoutePreview,
  pickDefaultCompareWorkers,
  planDelegateSpawns,
  resolveDelegateRoleState,
  resolveOrchestrationLimit,
  resolveSelectiveApplyPaths,
  toggleCompareWorker,
} from './orchestration'
import { emptySession, type Session, type SessionState, type Timeline } from './session'

type Json = Record<string, unknown>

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

const makeProvider = (
  id: string,
  family: string,
  defaultMode: string,
  modeIds: string[],
  over: Partial<Provider> = {},
): Provider => ({
  id,
  family,
  label: id,
  status: 'ready',
  enabled: true,
  models: [
    { id: `${id}-default`, label: `${id} default`, description: '', isDefault: true, thinking: [] },
    { id: `${id}-fast`, label: `${id} fast`, description: '', isDefault: false, thinking: [] },
  ],
  defaultMode,
  modes: modeIds.map((m) => ({ id: m, label: m, description: '' })),
  ...over,
})

const rawAgent = (id: string, over: Json = {}): Json => ({
  id,
  workspaceId: 'w1',
  title: `Agent ${id}`,
  provider: 'codex',
  cwd: '/repo',
  status: 'idle',
  requiresAttention: false,
  pendingPermissions: [],
  createdAt: '2026-12-03T00:00:00Z',
  updatedAt: '2026-12-03T00:00:00Z',
  ...over,
})

const rawBoardItem = (id: string, over: Json = {}): Json => ({
  id,
  kind: 'note',
  title: `Note ${id}`,
  path: `notes/${id}.md`,
  createdAt: '2026-12-03T00:00:00Z',
  updatedAt: '2026-12-03T01:00:00Z',
  ...over,
})

const rawBoard = (id: string, items: Json[]): Json => ({
  id,
  workspaceDir: '/repo',
  createdAt: '2026-12-03T00:00:00Z',
  updatedAt: '2026-12-03T01:00:00Z',
  items,
})

function createHarness(
  opts: {
    disconnected?: boolean
    providers?: Provider[]
    agents?: Record<string, Agent>
    timelines?: Record<string, Timeline>
    request?: (type: string, body?: Json, timeoutMs?: number) => Promise<Json>
    deps?: Partial<OrchestrationDeps>
  } = {},
) {
  const store = createStore<SessionState>(() => ({
    ...emptySession(),
    providers: opts.providers ?? [
      makeProvider('claude', 'claude', 'auto', ['default', 'acceptEdits', 'plan', 'auto'], {
        label: 'Claude',
        signedIn: true,
      }),
      makeProvider('codex', 'codex', 'auto', ['auto', 'read-only', 'plan', 'auto-review', 'full-access'], {
        label: 'Codex',
        signedIn: true,
      }),
      makeProvider('grok', 'grok', 'auto', ['default', 'acceptEdits', 'auto'], {
        label: 'Grok',
        signedIn: true,
      }),
    ],
    agents: opts.agents ?? {},
    timelines: opts.timelines ?? {},
  }))
  const request = vi.fn(opts.request ?? (async () => ({})))
  const upsertAgent = vi.fn((agent: Agent) => {
    store.setState((s) => ({ agents: { ...s.agents, [agent.id]: agent } }))
  })
  const upsertBoard = vi.fn((board: CollabBoard) => {
    store.setState((s) => ({ boards: { ...s.boards, [board.id]: board } }))
  })
  const loadTimeline = vi.fn(async () => {})
  const session = {
    store,
    client: { request },
    upsertAgent,
    upsertBoard,
    loadTimeline,
  } as unknown as Session

  const notices: { message: string; tone?: 'info' | 'error' }[] = []
  const notify = vi.fn((message: string, tone?: 'info' | 'error') => {
    notices.push({ message, tone })
  })
  const onWorkerApplied = vi.fn()
  const onWorkerOpened = vi.fn()
  const onWorkerCleanedUp = vi.fn()
  const onBoardItemUpdated = vi.fn()
  const onBoardItemDeleted = vi.fn()
  const onBoardCleared = vi.fn()

  let connected = !opts.disconnected
  const actions = createOrchestrationActions({
    getSession: () => (connected ? session : null),
    notify,
    onWorkerApplied,
    onWorkerOpened,
    onWorkerCleanedUp,
    onBoardItemUpdated,
    onBoardItemDeleted,
    onBoardCleared,
    ...opts.deps,
  })

  return {
    actions,
    store,
    request,
    upsertAgent,
    upsertBoard,
    loadTimeline,
    notify,
    notices,
    onWorkerApplied,
    onWorkerOpened,
    onWorkerCleanedUp,
    onBoardItemUpdated,
    onBoardItemDeleted,
    onBoardCleared,
    setConnected: (next: boolean) => {
      connected = next
    },
  }
}

describe('orchestration pure helpers', () => {
  const providers: Provider[] = [
    makeProvider('claude', 'claude', 'auto', ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'], {
      signedIn: true,
    }),
    makeProvider('codex', 'codex', 'auto', ['auto', 'read-only', 'plan', 'auto-review', 'full-access'], {
      signedIn: true,
    }),
    makeProvider('antigravity', 'antigravity', 'default', [
      'default',
      'acceptEdits',
      'plan',
      'auto',
      'bypassPermissions',
    ]),
    makeProvider('grok', 'grok', 'auto', ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'], {
      allowAutoRoute: false,
      signedIn: true,
    }),
    makeProvider('gemini', 'gemini', 'default', ['default', 'autoEdit', 'plan', 'yolo']),
  ]

  it('picks defaultOtherProvider preferring signed-in routable providers different from current', () => {
    expect(defaultOtherProvider('claude', providers)).toEqual({ provider: 'codex', model: 'codex-default' })
    expect(defaultOtherProvider('codex', [providers[1], providers[2], providers[3]])).toEqual({
      provider: 'antigravity',
      model: 'antigravity-default',
    })
    expect(defaultOtherProvider('grok', [providers[3]])).toEqual({ provider: 'grok', model: 'grok-default' })
    expect(
      defaultOtherProvider('claude', [makeProvider('down', 'claude', 'auto', ['auto'], { status: 'unavailable' })]),
    ).toBeNull()
  })

  it('ranks modes across provider families and honors declared capability modeRanks', () => {
    expect(modeRank('claude')).toBe(1)
    expect(modeRank('codex', 'read-only')).toBe(0)
    expect(modeRank('dsh', 'plan')).toBe(0)
    expect(modeRank('codex', 'auto')).toBe(2)
    expect(modeRank('codex', 'auto-review')).toBe(3)
    expect(modeRank('codex', 'full-access')).toBe(4)
    expect(modeRank('claude', 'plan')).toBe(0)
    expect(modeRank('claude', 'default')).toBe(1)
    expect(modeRank('claude', 'acceptEdits')).toBe(2)
    expect(modeRank('gemini', 'autoEdit')).toBe(2)
    expect(modeRank('claude', 'auto')).toBe(3)
    expect(modeRank('claude', 'bypassPermissions')).toBe(4)
    expect(modeRank('gemini', 'yolo')).toBe(4)

    const custom = makeProvider('custom', 'custom', 'safe', ['safe', 'fast'], {
      capabilities: { modeRanks: { safe: 0, fast: 4 } },
    })
    expect(modeRank('custom', 'fast', custom)).toBe(4)
    expect(modeForRank(custom, 2)).toBe('safe')
    expect(modeForRank(undefined, 2)).toBeUndefined()
  })

  it('preserves permission tiers for handoff modes', () => {
    const claudeAuto = makeAgent({ provider: 'claude', modeId: 'auto' })
    expect(defaultHandoffMode(claudeAuto, providers[2], 'in_place', providers)).toBe('auto')
    expect(defaultHandoffMode(claudeAuto, providers[1], 'in_place', providers)).toBe('auto-review')
    expect(defaultHandoffMode(claudeAuto, providers[4], 'in_place', providers)).toBe('autoEdit')

    const claudePlan = makeAgent({ provider: 'claude', modeId: 'plan' })
    expect(defaultHandoffMode(claudePlan, providers[1], 'in_place', providers)).toBe('read-only')
    expect(defaultHandoffMode(claudePlan, providers[1], 'new_conversation', providers)).toBe('auto')

    const roCapable = makeProvider('custom-ro', 'custom', 'default', ['default', 'inspect-only'], {
      capabilities: { readOnlyMode: 'inspect-only' },
    })
    expect(defaultHandoffMode(claudePlan, roCapable, 'in_place', [...providers, roCapable])).toBe('inspect-only')

    const claudeBypass = makeAgent({ provider: 'claude', modeId: 'bypassPermissions' })
    expect(defaultHandoffMode(claudeBypass, providers[0], 'in_place', providers, 4)).toBe('bypassPermissions')
    expect(defaultHandoffMode(claudeBypass, providers[0], 'in_place', providers, 3)).toBe('auto')
  })

  it('parses Meta-Router route previews and rejects payloads without a provider', () => {
    const parsed = parseRoutePreview({
      provider: 'codex',
      family: 'codex',
      label: 'Codex',
      model: 'gpt-5.4',
      reason: 'different_family · highest remaining quota (82%)',
      usedFallback: false,
      candidates: [
        null,
        { label: 'Missing provider' },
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
          model: 'gpt-5.4',
          signedIn: true,
          remainingQuotaPct: 82,
          eligible: true,
        },
      ],
    })
    expect(parsed).toEqual({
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
          model: undefined,
          signedIn: true,
          remainingQuotaPct: undefined,
          eligible: false,
          excludedReason: 'same family as caller',
        },
        {
          provider: 'codex',
          family: 'codex',
          label: 'codex',
          model: 'gpt-5.4',
          signedIn: true,
          remainingQuotaPct: 82,
          eligible: true,
          excludedReason: undefined,
        },
      ],
    })
    expect(parseRoutePreview({})).toBeNull()
  })

  it('plans single-target, multi-target fan-out, attachments, and auto-route delegate spawns', () => {
    const parent = makeAgent({ id: 'root-1', provider: 'claude' })
    expect(
      planDelegateSpawns({
        parent,
        prompt: '   ',
        isolation: 'readonly',
        notifyParent: false,
        targets: [{ provider: 'codex' }],
      }),
    ).toEqual([])

    const attachments: ContextAttachment[] = [
      { kind: 'message', text: 'Draft 1', label: 'Claude' },
      { kind: 'file', path: '/tmp/notes.md' },
      { kind: 'board', itemId: 'note-1' },
    ]
    const single = planDelegateSpawns({
      parent,
      prompt: 'Analyze tradeoffs',
      isolation: 'readonly',
      notifyParent: false,
      context: { mode: 'attach', attachments },
      targets: [{ provider: 'codex', model: 'gpt-5.4', modeId: 'auto' }],
      providers,
    })
    expect(single).toHaveLength(1)
    expect(single[0]).toEqual({
      parentAgentId: 'root-1',
      to: 'codex:gpt-5.4',
      isolation: 'shared-readonly',
      notifyParent: false,
      label: 'Analyze tradeoffs',
      prompt: 'Analyze tradeoffs',
      context: { mode: 'attach', attachments },
    })
    expect(single[0]).not.toHaveProperty('role')

    const fanout = planDelegateSpawns({
      parent,
      prompt: 'Write competing proposals',
      label: 'Proposal',
      isolation: 'isolated',
      notifyParent: true,
      context: { mode: 'diff', includeDiff: true },
      targets: [
        { provider: 'codex', model: 'gpt-5.4', modeId: 'auto' },
        { provider: 'grok', model: 'grok-3', modeId: 'acceptEdits' },
      ],
      providers,
      groupIdSeed: 'seed123',
    })
    expect(fanout).toHaveLength(2)
    expect(fanout[0]).toMatchObject({
      wakeGroupId: 'grp-seed123',
      label: 'Proposal · codex',
      isolation: 'isolated',
      modeId: 'auto',
      context: { mode: 'diff', includeDiff: true },
    })
    expect(fanout[1]).toMatchObject({
      wakeGroupId: 'grp-seed123',
      label: 'Proposal · grok',
      modeId: 'acceptEdits',
    })

    const routed = planDelegateSpawns({
      parent,
      prompt: 'Second opinion',
      isolation: 'readonly',
      notifyParent: false,
      context: { mode: 'brief' },
      route: { strategy: 'different_family', preferQuota: true },
    })
    expect(routed).toHaveLength(1)
    expect(routed[0].to).toBeUndefined()
    expect(routed[0].route).toEqual({ strategy: 'different_family', preferQuota: true })
    expect(routed[0]).not.toHaveProperty('role')
  })

  it('resolves and validates positive integer global orchestration limits', () => {
    expect(resolveOrchestrationLimit(undefined, 'maxDepth')).toBe(4)
    expect(resolveOrchestrationLimit(undefined, 'maxWorkersPerGroup')).toBe(4)
    expect(resolveOrchestrationLimit(undefined, 'maxConsecutiveFailures')).toBe(3)
    expect(resolveOrchestrationLimit(12, 'maxDepth')).toBe(12)
    expect(resolveOrchestrationLimit(0, 'maxDepth')).toBe(4)
    expect(resolveOrchestrationLimit(256, 'maxDepth')).toBe(4)
    expect(resolveOrchestrationLimit(2_147_483_647, 'maxWorkersPerGroup')).toBe(2_147_483_647)
    expect(resolveOrchestrationLimit(2_147_483_648, 'maxWorkersPerGroup')).toBe(4)
    expect(resolveOrchestrationLimit(1.5, 'maxConsecutiveFailures')).toBe(3)

    expect(parseOrchestrationLimitInput('1', 'maxDepth')).toBe(1)
    expect(parseOrchestrationLimitInput(' 255 ', 'maxDepth')).toBe(255)
    expect(parseOrchestrationLimitInput('0', 'maxDepth')).toBeNull()
    expect(parseOrchestrationLimitInput('256', 'maxDepth')).toBeNull()
    expect(parseOrchestrationLimitInput('-2', 'maxWorkersPerGroup')).toBeNull()
    expect(parseOrchestrationLimitInput('3.5', 'maxConsecutiveFailures')).toBeNull()
    expect(parseOrchestrationLimitInput('1e2', 'maxConsecutiveFailures')).toBeNull()
    expect(parseOrchestrationLimitInput('2147483647', 'maxConsecutiveFailures')).toBe(2_147_483_647)
    expect(parseOrchestrationLimitInput('2147483648', 'maxConsecutiveFailures')).toBeNull()
  })

  it('finds shortcut roles strictly by shortcut field and describes read-only vs writable permissions', () => {
    const namedOnly: ConfiguredAgentRole = {
      id: 'r-name',
      name: 'reviewer',
      provider: 'codex',
      modeId: 'read-only',
    }
    const boundWritable: ConfiguredAgentRole = {
      id: 'r-fix',
      name: 'fixer',
      provider: 'claude',
      shortcut: 'review',
      workspace: 'shared',
      modeId: 'auto',
    }
    const boundUnavailable: ConfiguredAgentRole = {
      id: 'r-side',
      name: 'quick',
      provider: 'offline',
      shortcut: 'btw',
      workspace: 'shared',
      modeId: 'read-only',
    }
    const list: Provider[] = [
      makeProvider('codex', 'codex', 'auto', ['auto', 'read-only'], { roles: [namedOnly] }),
      makeProvider('claude', 'claude', 'auto', ['default', 'plan', 'auto'], { roles: [boundWritable] }),
      makeProvider('offline', 'codex', 'auto', ['auto', 'read-only'], {
        status: 'unavailable',
        roles: [boundUnavailable],
      }),
    ]

    expect(findShortcutRole([list[0]], 'review')).toEqual({ status: 'missing' })
    const foundReview = findShortcutRole(list, 'review')
    expect(foundReview.status).toBe('ready')
    if (foundReview.status === 'ready') {
      expect(foundReview.role.id).toBe('r-fix')
      expect(describeRolePermissions(foundReview.role, foundReview.provider)).toEqual({
        modeId: 'auto',
        modeLabel: 'auto',
        isReadOnly: false,
        workspace: 'shared',
      })
    }

    const foundBtw = findShortcutRole(list, 'btw')
    expect(foundBtw.status).toBe('unavailable')
    if (foundBtw.status === 'unavailable') {
      expect(foundBtw.role.id).toBe('r-side')
      expect(describeRolePermissions(foundBtw.role, foundBtw.provider)).toEqual({
        modeId: 'read-only',
        modeLabel: 'read-only',
        isReadOnly: true,
        workspace: 'shared',
      })
    }

    expect(describeRolePermissions(namedOnly, list[0])).toEqual({
      modeId: 'read-only',
      modeLabel: 'read-only',
      isReadOnly: true,
      workspace: 'shared',
    })
    expect(describeRolePermissions({ ...namedOnly, workspace: 'isolated' }, list[0])).toEqual({
      modeId: 'read-only',
      modeLabel: 'read-only',
      isReadOnly: true,
      workspace: 'isolated',
    })
    expect(describeRolePermissions({ ...boundWritable, workspace: undefined }, list[1])).toEqual({
      modeId: 'auto',
      modeLabel: 'auto',
      isReadOnly: false,
      workspace: 'isolated',
    })
  })

  it('prioritizes explicit role workspace/context/notifyParent in delegation without bypassing explicit read-only', () => {
    const parent = makeAgent({ id: 'root-1', provider: 'claude' })
    const sharedWritableRole: ConfiguredAgentRole = {
      id: 'r-fix',
      name: 'fixer',
      provider: 'codex',
      modeId: 'auto',
      workspace: 'shared',
      context: 'diff',
      notifyParent: false,
    }
    const sharedReadOnlyRole: ConfiguredAgentRole = {
      id: 'r-rev',
      name: 'auditor',
      provider: 'codex',
      modeId: 'read-only',
      workspace: 'shared',
      context: 'diff',
      notifyParent: false,
    }
    const codexWithRoles = makeProvider('codex', 'codex', 'auto', ['auto', 'read-only'], {
      roles: [sharedWritableRole, sharedReadOnlyRole],
    })
    const attachments: ContextAttachment[] = [{ kind: 'file', path: 'src/auth.ts' }]

    const [roleShared] = planDelegateSpawns({
      parent,
      prompt: 'Inspect auth',
      isolation: 'isolated',
      notifyParent: true,
      context: { mode: 'attach', attachments, includeDiff: true },
      targets: [{ provider: 'codex', model: 'codex-fast', modeId: 'full-access', agentRoleId: 'r-fix' }],
      providers: [codexWithRoles],
    })
    expect(roleShared).toEqual({
      parentAgentId: 'root-1',
      agentRoleId: 'r-fix',
      to: 'codex',
      isolation: 'shared',
      notifyParent: false,
      label: 'Inspect auth',
      prompt: 'Inspect auth',
      context: { mode: 'diff', attachments },
    })
    expect(roleShared).not.toHaveProperty('role')

    const [explicitReadonly] = planDelegateSpawns({
      parent,
      prompt: 'Inspect safely',
      isolation: 'readonly',
      notifyParent: true,
      context: { mode: 'clean' },
      targets: [{ provider: 'codex', agentRoleId: 'r-fix', role: sharedWritableRole }],
      providers: [codexWithRoles],
    })
    expect(explicitReadonly.isolation).toBe('shared-readonly')
    expect(explicitReadonly.context).toEqual({ mode: 'diff' })
    expect(explicitReadonly.notifyParent).toBe(false)

    expect(
      resolveDelegateRoleState({
        role: sharedWritableRole,
        provider: codexWithRoles,
        userIsolation: 'isolated',
        userContextMode: 'clean',
        userNotifyParent: true,
        hasGitChanges: false,
      }),
    ).toMatchObject({
      workspaceKind: 'shared-writable',
      isolation: 'isolated',
      contextMode: 'diff',
      notifyParent: false,
      roleForcesReadonly: false,
      contextLockedByRole: true,
      notifyLockedByRole: true,
    })

    expect(
      resolveDelegateRoleState({
        role: sharedWritableRole,
        provider: codexWithRoles,
        userIsolation: 'readonly',
        userContextMode: 'clean',
        userNotifyParent: true,
        hasGitChanges: false,
      }),
    ).toMatchObject({
      workspaceKind: 'readonly',
      isolation: 'readonly',
    })

    const unsetReadOnlyRole: ConfiguredAgentRole = {
      id: 'r-plan',
      name: 'planner',
      provider: 'codex',
      modeId: 'read-only',
    }
    const [delegateUnsetReadOnly] = planDelegateSpawns({
      parent,
      prompt: 'Plan isolated work',
      isolation: 'isolated',
      notifyParent: true,
      context: { mode: 'clean' },
      targets: [{ provider: 'codex', agentRoleId: 'r-plan', role: unsetReadOnlyRole }],
      providers: [codexWithRoles],
    })
    expect(delegateUnsetReadOnly.isolation).toBe('isolated')
    expect(
      resolveDelegateRoleState({
        role: unsetReadOnlyRole,
        provider: codexWithRoles,
        userIsolation: 'isolated',
        userContextMode: 'clean',
        userNotifyParent: true,
        hasGitChanges: false,
      }),
    ).toMatchObject({
      workspaceKind: 'isolated',
      isolation: 'isolated',
      roleForcesReadonly: false,
    })

    expect(
      resolveDelegateRoleState({
        role: sharedReadOnlyRole,
        provider: codexWithRoles,
        userIsolation: 'isolated',
        userContextMode: 'clean',
        userNotifyParent: true,
        hasGitChanges: false,
      }),
    ).toMatchObject({
      workspaceKind: 'readonly',
      isolation: 'readonly',
      roleForcesReadonly: true,
    })

    expect(buildShortcutReviewPrompt('Check races', ['a.ts', 'b.ts'])).toBe(
      'Review the current changes.\n\nFocus files:\n- a.ts\n- b.ts\n\nExtra focus: Check races',
    )
  })

  it('picks default compare workers preferring latest wakeGroup cohort and toggles within bounds', () => {
    const w1 = makeAgent({ id: 'w1', createdAt: '2026-12-04T00:01:00Z' })
    const w2 = makeAgent({ id: 'w2', createdAt: '2026-12-04T00:02:00Z' })
    const w3 = makeAgent({ id: 'w3', createdAt: '2026-12-04T00:03:00Z', lineage: { wakeGroupId: 'grp-a' } })
    const w4 = makeAgent({ id: 'w4', createdAt: '2026-12-04T00:04:00Z', lineage: { wakeGroupId: 'grp-a' } })
    const w5 = makeAgent({ id: 'w5', createdAt: '2026-12-04T00:05:00Z' })

    expect(pickDefaultCompareWorkers([w1, w2])).toEqual(['w1', 'w2'])
    expect(pickDefaultCompareWorkers([w1, w2, w3, w4])).toEqual(['w3', 'w4'])
    expect(pickDefaultCompareWorkers([w1, w2, w3, w5])).toEqual(['w2', 'w3', 'w5'])

    expect(toggleCompareWorker(['w1'], 'w1')).toEqual(['w1'])
    expect(toggleCompareWorker(['w1', 'w2'], 'w1')).toEqual(['w2'])
    expect(toggleCompareWorker(['w1', 'w2'], 'w3')).toEqual(['w1', 'w2', 'w3'])
    expect(toggleCompareWorker(['w1', 'w2', 'w3'], 'w4')).toEqual(['w2', 'w3', 'w4'])
  })

  it('resolves selective apply paths for both string lists and diff file objects in display order without duplicates', () => {
    expect(
      resolveSelectiveApplyPaths(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/b.ts'], new Set(['src/c.ts', 'src/a.ts'])),
    ).toEqual(['src/a.ts', 'src/c.ts'])
    expect(
      resolveSelectiveApplyPaths([{ path: 'a.ts' }, { path: 'b.ts' }, { path: 'c.ts' }], ['c.ts', 'a.ts']),
    ).toEqual(['a.ts', 'c.ts'])
    expect(resolveSelectiveApplyPaths([{ path: 'a.ts' }, { path: 'b.ts' }], new Set(['a.ts', 'b.ts']))).toEqual([
      'a.ts',
      'b.ts',
    ])
    expect(resolveSelectiveApplyPaths([{ path: 'a.ts' }], new Set())).toEqual([])
  })
})

describe('createOrchestrationActions', () => {
  it('dispatches @model mentions, upserts created workers, and reports partial or multi-model results', async () => {
    const parent = makeAgent({ id: 'p1', provider: 'claude' })
    const h = createHarness({
      request: async (_type, body) => {
        if (body?.to === 'grok') throw new Error('quota exceeded')
        return { agent: rawAgent(`w-${String(body?.to)}`, { provider: String(body?.to), parentId: 'p1' }) }
      },
    })

    const partial = await h.actions.dispatchMentionedModels(
      parent,
      [{ provider: 'codex' }, { provider: 'grok' }],
      'Check auth flow',
    )
    expect(partial.created.map((a) => a.id)).toEqual(['w-codex'])
    expect(partial.failedTargets).toEqual([{ provider: 'grok' }])
    expect(h.upsertAgent).toHaveBeenCalledTimes(1)
    expect(h.notices).toEqual([
      { message: 'Sent to Codex', tone: undefined },
      { message: 'Send failed: quota exceeded', tone: 'error' },
    ])

    const both = await h.actions.dispatchMentionedModels(
      parent,
      [{ provider: 'codex' }, { provider: 'claude' }],
      'Compare designs',
    )
    expect(both.created).toHaveLength(2)
    expect(h.notices.at(-1)).toEqual({ message: 'Sent to 2 models', tone: undefined })

    const empty = await h.actions.dispatchMentionedModels(parent, [{ provider: 'codex' }], '   ')
    expect(empty).toEqual({ created: [], failedTargets: [{ provider: 'codex' }] })
  })

  it('passes resolved modeId for cross-provider mentions, preserves parent mode on same-provider, and omits modeId for roles', async () => {
    const role = {
      id: 'r-1',
      name: 'reviewer',
      provider: 'codex',
      model: 'codex-fast',
      modeId: 'auto-review',
    }
    const parent = makeAgent({ id: 'p1', provider: 'claude', modeId: 'plan' })
    const h = createHarness({
      providers: [
        makeProvider('claude', 'claude', 'auto', ['default', 'acceptEdits', 'plan', 'auto'], {
          label: 'Claude',
          signedIn: true,
        }),
        makeProvider('codex', 'codex', 'auto', ['auto', 'read-only', 'plan', 'auto-review', 'full-access'], {
          label: 'Codex',
          signedIn: true,
          roles: [role],
        }),
      ],
      deps: {
        defaultMentionMode: (provider) => (provider.id === 'codex' ? 'read-only' : 'default'),
      },
      request: async (_type, body) => ({
        agent: rawAgent(`w-${String(body?.to)}`, { provider: String(body?.to), parentId: 'p1' }),
      }),
    })

    await h.actions.dispatchMentionedModels(
      parent,
      [
        { provider: 'claude', model: 'claude-fast' },
        { provider: 'codex' },
        { provider: 'codex', role, model: role.model },
      ],
      'Check auth flow',
    )

    expect(h.request).toHaveBeenCalledTimes(3)
    expect(h.request.mock.calls[0][1]).toMatchObject({ to: 'claude', model: 'claude-fast', modeId: 'plan' })
    expect(h.request.mock.calls[1][1]).toMatchObject({ to: 'codex', modeId: 'read-only' })
    expect(h.request.mock.calls[2][1]).toMatchObject({ to: 'codex', agentRoleId: 'r-1' })
    expect(h.request.mock.calls[2][1]).not.toHaveProperty('modeId')

    const mobileHarness = createHarness({
      request: async (_type, body) => ({
        agent: rawAgent(`w-${String(body?.to)}`, { provider: String(body?.to), parentId: 'p1' }),
      }),
    })
    await mobileHarness.actions.dispatchMentionedModels(parent, [{ provider: 'codex' }], 'Check auth flow')
    expect(mobileHarness.request.mock.calls[0][1]).not.toHaveProperty('modeId')
  })

  it('sends follow-ups and stops workers with error notifications on failure', async () => {
    const h = createHarness({
      request: async (type, body) => {
        if (type === 'agent.worker.send.request' && body?.workerId === 'w-bad') throw new Error('worker gone')
        if (type === 'agent.worker.cancel.request' && body?.workerId === 'w-err') throw new Error('already idle')
        return {}
      },
    })

    expect(await h.actions.sendToWorker('w1', '   ')).toBe(false)
    expect(await h.actions.sendToWorker('w1', '  continue please  ')).toBe(true)
    expect(h.request).toHaveBeenCalledWith('agent.worker.send.request', { workerId: 'w1', text: 'continue please' })

    expect(await h.actions.sendToWorker('w-bad', 'hi')).toBe(false)
    expect(h.notices.at(-1)).toEqual({ message: 'Could not send to worker: worker gone', tone: 'error' })

    expect(await h.actions.stopWorker('w1')).toBe(true)
    expect(h.request).toHaveBeenCalledWith('agent.worker.cancel.request', { workerId: 'w1' })

    expect(await h.actions.stopWorker('w-err')).toBe(false)
    expect(h.notices.at(-1)).toEqual({ message: 'Could not stop: already idle', tone: 'error' })
  })

  it('deduplicates concurrent applyWorkerChanges, distinguishes isolated-dir vs worktree toasts, and calls onWorkerApplied', async () => {
    const parent = makeAgent({ id: 'p1', cwd: '/repo/main' })
    const wtWorker = makeAgent({ id: 'w-wt', parentId: 'p1', cwd: '/repo/wt' })
    const isoWorker = makeAgent({ id: 'w-iso', lineage: { parentAgentId: 'p1' }, cwd: '/repo/iso' })
    const failWorker = makeAgent({ id: 'w-fail', parentId: 'p1' })
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const h = createHarness({
      agents: { p1: parent, 'w-wt': wtWorker, 'w-iso': isoWorker, 'w-fail': failWorker },
      request: async (_type, body) => {
        if (body?.workerId === 'w-wt') {
          await gate
          return { diffStat: { additions: 12, deletions: 4 } }
        }
        if (body?.workerId === 'w-fail') throw new Error('merge conflict')
        return { isolation: 'isolated-dir', copiedFiles: ['report.md', 'summary.md'] }
      },
    })

    const first = h.actions.applyWorkerChanges(wtWorker, { removeWorktree: false, paths: ['a.ts'], overwrite: true })
    const duplicate = await h.actions.applyWorkerChanges(wtWorker)
    expect(duplicate).toEqual({ ok: false })
    expect(h.request).toHaveBeenCalledTimes(1)

    release()
    expect(await first).toEqual({ ok: true })
    expect(h.request).toHaveBeenCalledWith(
      'agent.worker.apply.request',
      { workerId: 'w-wt', removeWorktree: false, paths: ['a.ts'], overwrite: true },
      90_000,
    )
    expect(h.onWorkerApplied).toHaveBeenCalledWith(wtWorker, parent)
    expect(h.notices[0]).toEqual({ message: 'Applied changes (+12 −4)', tone: undefined })

    expect(await h.actions.applyWorkerChanges(isoWorker)).toEqual({ ok: true })
    expect(h.request).toHaveBeenLastCalledWith('agent.worker.apply.request', { workerId: 'w-iso' }, 90_000)
    expect(h.onWorkerApplied).toHaveBeenLastCalledWith(isoWorker, parent)
    expect(h.notices[1]).toEqual({ message: 'Copied 2 files to workspace', tone: undefined })

    expect(await h.actions.applyWorkerChanges(failWorker)).toEqual({ ok: false, error: 'merge conflict' })
    expect(h.notices[2]).toEqual({ message: 'Could not apply worker changes: merge conflict', tone: 'error' })
  })

  it('cleans up single workers, reconciles concurrently without duplicate RPCs, and cleans settled worktrees', async () => {
    let releaseReconcile!: () => void
    const gate = new Promise<void>((r) => {
      releaseReconcile = r
    })
    let settledCall = 0
    const h = createHarness({
      request: async (type) => {
        if (type === 'agent.worker.reconcile.request') {
          await gate
          return {}
        }
        if (type === 'agent.worker.cleanup_settled.request') {
          settledCall++
          if (settledCall === 1) return { cleanedWorkerIds: ['w1', 'w2'], failed: [] }
          if (settledCall === 2) return { cleanedWorkerIds: ['w3'], failed: [] }
          return { cleanedWorkerIds: [], failed: [{ workerId: 'w4', error: 'dirty worktree' }] }
        }
        return {}
      },
    })

    expect(await h.actions.cleanupWorker('w1', true)).toBe(true)
    expect(h.request).toHaveBeenCalledWith('agent.worker.cleanup.request', { workerId: 'w1', force: true }, 60_000)
    expect(h.onWorkerCleanedUp).toHaveBeenCalledWith('w1')
    expect(h.notices[0]).toEqual({ message: 'Worker archived', tone: undefined })

    const r1 = h.actions.reconcileWorkers('p1')
    const r2 = h.actions.reconcileWorkers('p1')
    releaseReconcile()
    await Promise.all([r1, r2])
    const reconcileCalls = h.request.mock.calls.filter(([type]) => type === 'agent.worker.reconcile.request')
    expect(reconcileCalls).toHaveLength(1)
    expect(reconcileCalls[0]).toEqual(['agent.worker.reconcile.request', { parentAgentId: 'p1' }, 20_000])

    expect(await h.actions.cleanupSettledWorkers('p1')).toBe(2)
    expect(h.notices.at(-1)).toEqual({ message: 'Cleaned up 2 worktrees', tone: undefined })

    expect(await h.actions.cleanupSettledWorkers('p1')).toBe(1)
    expect(h.notices.at(-1)).toEqual({ message: 'Cleaned up 1 worktree', tone: undefined })

    expect(await h.actions.cleanupSettledWorkers('p1')).toBe(0)
    expect(h.notices.at(-1)).toEqual({ message: 'dirty worktree', tone: undefined })
  })

  it('enforces mutual exclusion between dismissProblem and resumeCollaboration and batches dismissAllProblems', async () => {
    let releaseDismiss!: () => void
    const dismissGate = new Promise<void>((r) => {
      releaseDismiss = r
    })
    let releaseResume!: () => void
    const resumeGate = new Promise<void>((r) => {
      releaseResume = r
    })
    const h = createHarness({
      request: async (type, body) => {
        if (type === 'clear_agent_attention' && body?.agentId === 'race-1') {
          await dismissGate
          return { agent: rawAgent('race-1') }
        }
        if (type === 'agent.inbox.resume.request' && body?.agentId === 'race-2') {
          await resumeGate
          return {}
        }
        if (body?.agentId === 'bad-2') throw new Error('offline')
        if (type === 'clear_agent_attention') {
          return { agent: rawAgent(String(body?.agentId)) }
        }
        return {}
      },
    })

    const cleared = await h.actions.dismissAllProblems(['a1', 'a1', 'a2'])
    expect(cleared).toBe(2)
    expect(h.request).toHaveBeenCalledTimes(2)
    expect(h.notices.at(-1)).toEqual({ message: 'Notifications cleared', tone: undefined })

    const partial = await h.actions.dismissAllProblems(['ok-1', 'bad-2', 'ok-3'])
    expect(partial).toBe(2)
    expect(h.notices.at(-1)).toEqual({ message: 'Could not clear notification: offline', tone: 'error' })

    const pendingDismiss = h.actions.dismissProblem('race-1')
    expect(await h.actions.resumeCollaboration('race-1')).toBe(false)
    expect(await h.actions.dismissProblem('race-1')).toBe(false)
    releaseDismiss()
    expect(await pendingDismiss).toBe(true)

    const pendingResume = h.actions.resumeCollaboration('race-2')
    expect(await h.actions.dismissProblem('race-2')).toBe(false)
    expect(await h.actions.resumeCollaboration('race-2')).toBe(false)
    releaseResume()
    expect(await pendingResume).toBe(true)
    expect(h.notices.at(-1)).toEqual({ message: 'Collaboration resumed', tone: undefined })

    await h.actions.clearWorkerAttention('w9')
    expect(h.request).toHaveBeenLastCalledWith('clear_agent_attention', { agentId: 'w9' })
  })

  it('fetches worker diff and artifacts with canonical parsing and handles disconnection', async () => {
    const h = createHarness({
      request: async (type) => {
        if (type === 'agent.worker.diff.request') {
          return {
            workerId: 'w1',
            fromDirty: true,
            diffTooLarge: true,
            files: [
              {
                path: 'src/a.ts',
                isNew: false,
                isDeleted: false,
                additions: 7,
                deletions: 2,
                status: 'ok',
                hunks: [
                  {
                    oldStart: 1,
                    oldCount: 2,
                    newStart: 1,
                    newCount: 3,
                    lines: [{ type: 'add', content: 'const x = 1' }],
                  },
                ],
              },
            ],
          }
        }
        return {
          workerId: 'w1',
          runDir: '/runs/w1',
          workspaceDir: '/repo',
          artifacts: [{ relativePath: 'notes.md', sizeBytes: 42, modifiedAt: '2026-12-03T00:00:00Z' }],
          file: {
            relativePath: 'notes.md',
            absolutePath: '/runs/w1/notes.md',
            content: '# Notes',
            truncated: false,
            isBinary: false,
            sizeBytes: 7,
          },
        }
      },
    })

    const diff = await h.actions.fetchWorkerDiff('w1')
    expect(diff).toMatchObject({
      workerId: 'w1',
      fromDirty: true,
      truncated: true,
      totalFiles: 1,
      additions: 7,
      deletions: 2,
    })
    expect(diff.files).toHaveLength(1)
    expect(diff.files[0].hunks[0].lines[0]).toEqual({ kind: 'add', content: 'const x = 1' })

    const artifacts = await h.actions.fetchWorkerArtifacts('w1', 'notes.md')
    expect(artifacts).toEqual({
      workerId: 'w1',
      runDir: '/runs/w1',
      workspaceDir: '/repo',
      artifacts: [{ relativePath: 'notes.md', sizeBytes: 42, modifiedAt: '2026-12-03T00:00:00Z' }],
      file: {
        relativePath: 'notes.md',
        absolutePath: '/runs/w1/notes.md',
        content: '# Notes',
        truncated: false,
        isBinary: false,
        sizeBytes: 7,
      },
    })

    h.setConnected(false)
    await expect(h.actions.fetchWorkerDiff('w1')).rejects.toThrow('Not connected')
    await expect(h.actions.fetchWorkerArtifacts('w1')).rejects.toThrow('Not connected')
  })

  it('reads, updates, deletes, and clears board items while firing callbacks and upserting boards', async () => {
    const h = createHarness({
      request: async (type, body) => {
        if (type === 'agent.board.read.request') {
          if (body?.itemId === 'missing') return {}
          return {
            boardId: 'b1',
            item: rawBoardItem('i1'),
            absolutePath: '/boards/b1/notes/i1.md',
            content: 'hello board',
            truncated: false,
            isBinary: false,
            sizeBytes: 11,
          }
        }
        if (type === 'agent.board.update.request') {
          const item = rawBoardItem('i1', { title: body?.title ?? 'Note i1' })
          return { board: rawBoard('b1', [item]), item }
        }
        return { board: rawBoard('b1', []) }
      },
    })

    const read = await h.actions.readBoardItem('b1', 'i1')
    expect(read.content).toBe('hello board')
    expect(read.item.id).toBe('i1')
    await expect(h.actions.readBoardItem('b1', 'missing')).rejects.toThrow('Unknown board item')

    const updated = await h.actions.updateBoardItem('b1', 'i1', {
      title: '  Updated Title  ',
      content: 'new body',
      expectedUpdatedAt: '2026-12-03T01:00:00Z',
    })
    expect(updated?.title).toBe('Updated Title')
    expect(h.upsertBoard).toHaveBeenCalledTimes(1)
    expect(h.onBoardItemUpdated).toHaveBeenCalledWith('b1', updated as BoardItem)
    expect(h.notices.at(-1)).toEqual({ message: 'Saved changes', tone: undefined })

    expect(await h.actions.deleteBoardItem('b1', 'i1')).toBe(true)
    expect(h.upsertBoard).toHaveBeenCalledTimes(2)
    expect(h.onBoardItemDeleted).toHaveBeenCalledWith('b1', 'i1')
    expect(h.notices.at(-1)).toEqual({ message: 'Removed from shared notes', tone: undefined })

    expect(await h.actions.clearBoard('b1')).toBe(true)
    expect(h.request).toHaveBeenLastCalledWith('agent.board.delete.request', { boardId: 'b1', clearAll: true }, 30_000)
    expect(h.upsertBoard).toHaveBeenCalledTimes(3)
    expect(h.onBoardCleared).toHaveBeenCalledWith('b1')
    expect(h.notices.at(-1)).toEqual({ message: 'Cleared shared notes', tone: undefined })

    h.setConnected(false)
    expect(await h.actions.updateBoardItem('b1', 'i1', { content: 'x' })).toBeNull()
    expect(await h.actions.deleteBoardItem('b1', 'i1')).toBe(false)
    expect(await h.actions.clearBoard('b1')).toBe(false)
    expect(h.notices.at(-1)).toEqual({ message: 'Not connected', tone: 'error' })
  })

  it('extracts the latest non-empty assistant reply from session timelines', () => {
    const h = createHarness({
      timelines: {
        a1: {
          items: [
            { kind: 'assistant', text: 'First answer' },
            { kind: 'user', text: 'Follow up' },
            { kind: 'assistant', text: '  Final answer  ' },
            { kind: 'assistant', text: '   ' },
          ],
          hasOlder: false,
          loading: false,
          loadingOlder: false,
        },
      },
    })
    expect(h.actions.lastAssistantReply('a1')).toBe('Final answer')
    expect(h.actions.lastAssistantReply('missing')).toBe('')
  })

  it('previews routes, spawns delegated/review/side-chat workers, and prepares/executes handoffs', async () => {
    const parent = makeAgent({ id: 'p1', provider: 'claude', model: 'claude-default' })
    const boundSideRole: ConfiguredAgentRole = {
      id: 'role-side',
      name: 'quick-ask',
      provider: 'claude',
      shortcut: 'btw',
      workspace: 'shared',
      context: 'fork',
      notifyParent: false,
      modeId: 'plan',
    }
    const boundReviewRole: ConfiguredAgentRole = {
      id: 'role-review',
      name: 'code-fixer',
      provider: 'codex',
      shortcut: 'review',
      workspace: 'shared',
      context: 'diff',
      notifyParent: false,
      modeId: 'auto',
    }
    const h = createHarness({
      providers: [
        makeProvider('claude', 'claude', 'auto', ['default', 'acceptEdits', 'plan', 'auto'], {
          label: 'Claude',
          signedIn: true,
          roles: [boundSideRole],
        }),
        makeProvider('codex', 'codex', 'auto', ['auto', 'read-only', 'plan', 'auto-review', 'full-access'], {
          label: 'Codex',
          signedIn: true,
          roles: [boundReviewRole],
        }),
        makeProvider('grok', 'grok', 'auto', ['default', 'acceptEdits', 'auto'], {
          label: 'Grok',
          signedIn: true,
        }),
      ],
      agents: { p1: parent },
      request: async (type, body) => {
        if (type === 'agent.orchestration.route.request') {
          if ((body?.route as { strategy?: string } | undefined)?.strategy === 'any') return {}
          return {
            provider: 'codex',
            label: 'Codex',
            model: 'gpt-5.4',
            reason: 'different_family',
            candidates: [],
          }
        }
        if (type === 'agent.worker.spawn.request') {
          const to = String(body?.to ?? 'codex')
          const provider = to.split(':')[0]
          const tag = String(body?.roleShortcut ?? body?.origin ?? body?.role ?? 'worker')
          return { agent: rawAgent(`w-${provider}-${tag}`, { provider, parentId: 'p1' }) }
        }
        if (type === 'agent.handoff.prepare.request') {
          return { brief: 'Prepared summary' }
        }
        if (type === 'agent.handoff.request') {
          if (body?.provider === 'fail-provider') throw new Error('provider disabled')
          return {
            agent: rawAgent(body?.mode === 'new_conversation' ? 'p2' : 'p1', { provider: String(body?.provider) }),
          }
        }
        return {}
      },
    })

    const preview = await h.actions.previewRoute('p1', { strategy: 'different_family' })
    expect(preview.provider).toBe('codex')
    expect(h.request).toHaveBeenCalledWith(
      'agent.orchestration.route.request',
      { agentId: 'p1', callerProvider: 'claude', route: { strategy: 'different_family' } },
      15_000,
    )
    await expect(h.actions.previewRoute(parent, { strategy: 'any' })).rejects.toThrow('No matching provider available')

    const singleDelegated = await h.actions.spawnDelegatedWorkers(parent, {
      prompt: 'Check types',
      isolation: 'readonly',
      notifyParent: false,
      targets: [{ provider: 'codex' }],
      openView: false,
    })
    expect(singleDelegated).toHaveLength(1)
    expect(h.request.mock.calls.at(-1)?.[1]).toEqual({
      parentAgentId: 'p1',
      to: 'codex',
      isolation: 'shared-readonly',
      notifyParent: false,
      label: 'Check types',
      prompt: 'Check types',
    })
    expect(h.request.mock.calls.at(-1)?.[1]).not.toHaveProperty('role')
    expect(h.onWorkerOpened).not.toHaveBeenCalled()
    expect(h.notices.at(-1)).toEqual({ message: 'Delegated to Codex', tone: undefined })

    const delegated = await h.actions.spawnDelegatedWorkers(parent, {
      prompt: 'Audit API',
      isolation: 'readonly',
      notifyParent: false,
      targets: [{ provider: 'codex' }, { provider: 'grok' }],
    })
    expect(delegated).toHaveLength(2)
    expect(h.request.mock.calls.at(-2)?.[1]).not.toHaveProperty('role')
    expect(h.request.mock.calls.at(-1)?.[1]).not.toHaveProperty('role')
    expect(h.onWorkerOpened).toHaveBeenCalledWith('p1', 'w-codex-worker')
    expect(h.notices.at(-1)).toEqual({ message: 'Delegated to 2 models', tone: undefined })

    const shortcutReview = await h.actions.spawnShortcutReview(parent, 'Check locks', ['a.ts'])
    expect(shortcutReview?.id).toBe('w-codex-review')
    const shortcutReviewBody = h.request.mock.calls.at(-1)?.[1]
    expect(shortcutReviewBody).toEqual({
      parentAgentId: 'p1',
      to: 'codex',
      agentRoleId: 'role-review',
      roleShortcut: 'review',
      label: 'Review · Check locks',
      prompt: 'Review the current changes.\n\nFocus files:\n- a.ts\n\nExtra focus: Check locks',
    })
    expect(shortcutReviewBody).not.toHaveProperty('role')
    expect(shortcutReviewBody).not.toHaveProperty('isolation')
    expect(shortcutReviewBody).not.toHaveProperty('context')
    expect(shortcutReviewBody).not.toHaveProperty('notifyParent')
    expect(h.notices.at(-1)).toEqual({ message: 'Started @code-fixer (auto) in Codex', tone: undefined })

    const reviewer = await h.actions.spawnReviewWorker(parent, 'codex', 'codex-default', 'Check locks', ['a.ts'], true)
    expect(reviewer?.id).toBe('w-codex-review')
    const directReviewBody = h.request.mock.calls.at(-1)?.[1]
    expect(directReviewBody).toMatchObject({
      parentAgentId: 'p1',
      to: 'codex:codex-default',
      origin: 'review',
      isolation: 'shared-readonly',
      context: { mode: 'diff' },
      notifyParent: true,
    })
    expect(directReviewBody).not.toHaveProperty('role')
    expect(directReviewBody).not.toHaveProperty('agentRoleId')
    expect(h.notices.at(-1)).toEqual({ message: 'Review started in Codex', tone: undefined })

    expect(await h.actions.spawnSideChat(parent, '   ')).toBeNull()
    const side = await h.actions.spawnSideChat(parent, 'Explain mutex')
    expect(side?.id).toBe('w-claude-btw')
    const boundSideBody = h.request.mock.calls.at(-1)?.[1]
    expect(boundSideBody).toEqual({
      parentAgentId: 'p1',
      to: 'claude',
      agentRoleId: 'role-side',
      roleShortcut: 'btw',
      label: 'Explain mutex',
      prompt: 'Explain mutex',
    })
    expect(boundSideBody).not.toHaveProperty('role')
    expect(boundSideBody).not.toHaveProperty('isolation')
    expect(boundSideBody).not.toHaveProperty('context')
    expect(boundSideBody).not.toHaveProperty('notifyParent')

    const sideOther = await h.actions.spawnSideChat(parent, 'Second opinion', 'codex')
    expect(sideOther?.id).toBe('w-codex-side')
    const directSideBody = h.request.mock.calls.at(-1)?.[1]
    expect(directSideBody).toEqual({
      parentAgentId: 'p1',
      to: 'codex',
      origin: 'side',
      isolation: 'shared-readonly',
      context: { mode: 'fork' },
      notifyParent: false,
      label: 'Second opinion',
      prompt: 'Second opinion',
    })
    expect(directSideBody).not.toHaveProperty('role')
    expect(directSideBody).not.toHaveProperty('agentRoleId')

    expect(await h.actions.prepareHandoffBrief('p1')).toBe('Prepared summary')

    const inPlace = await h.actions.executeHandoff({
      agentId: 'p1',
      provider: 'codex',
      model: 'codex-default',
      mode: 'in_place',
      brief: 'Summary',
    })
    expect(inPlace?.id).toBe('p1')
    expect(h.loadTimeline).toHaveBeenCalledWith('p1', { quiet: true })
    expect(h.notices.at(-1)).toEqual({ message: 'Handed off to Codex', tone: undefined })

    const fresh = await h.actions.executeHandoff({
      agentId: 'p1',
      provider: 'grok',
      mode: 'new_conversation',
      brief: 'Summary',
      initialPrompt: '  Implement cleanly  ',
    })
    expect(fresh?.id).toBe('p2')
    expect(h.notices.at(-1)).toEqual({ message: 'Started clean conversation in Grok', tone: undefined })

    const remoteInPlace = await h.actions.executeHandoff({
      agentId: 'p1',
      provider: 'claude',
      model: 'claude-default',
      agentHost: 'host_mini',
      agentHostName: 'Mini 01',
      mode: 'in_place',
      brief: 'Summary',
    })
    expect(remoteInPlace?.id).toBe('p1')
    expect(h.request.mock.calls.at(-1)?.[1]).toMatchObject({
      agentId: 'p1',
      provider: 'claude',
      model: 'claude-default',
      agentHost: 'host_mini',
      mode: 'in_place',
    })
    expect(h.notices.at(-1)).toEqual({ message: 'Handed off to Claude · Mini 01', tone: undefined })

    await expect(
      h.actions.executeHandoff({
        agentId: 'p1',
        provider: 'fail-provider',
        mode: 'in_place',
        brief: 'Summary',
      }),
    ).rejects.toThrow('provider disabled')
  })

  it('guides users to Settings → Roles instead of falling back when review or /btw shortcut roles are missing or unavailable', async () => {
    const parent = makeAgent({ id: 'p1', provider: 'claude', model: 'claude-default' })
    const unavailableBtw: ConfiguredAgentRole = {
      id: 'r-btw-off',
      name: 'offline-btw',
      provider: 'codex',
      shortcut: 'btw',
      modeId: 'read-only',
    }
    const onShortcutRoleUnavailable = vi.fn()
    const h = createHarness({
      providers: [
        makeProvider('claude', 'claude', 'auto', ['default', 'plan', 'auto'], {
          label: 'Claude',
          signedIn: true,
        }),
        makeProvider('codex', 'codex', 'auto', ['auto', 'read-only'], {
          label: 'Codex',
          status: 'unavailable',
          roles: [unavailableBtw],
        }),
      ],
      deps: { onShortcutRoleUnavailable },
    })

    expect(await h.actions.spawnShortcutReview(parent, 'Check auth', ['a.ts'])).toBeNull()
    expect(await h.actions.spawnSideChat(parent, 'Quick question')).toBeNull()
    expect(h.request).not.toHaveBeenCalled()
    expect(onShortcutRoleUnavailable).toHaveBeenNthCalledWith(1, 'review', { status: 'missing' })
    expect(onShortcutRoleUnavailable).toHaveBeenNthCalledWith(
      2,
      'btw',
      expect.objectContaining({ status: 'unavailable', role: unavailableBtw }),
    )

    const defaultNotifyHarness = createHarness({
      providers: [makeProvider('claude', 'claude', 'auto', ['default', 'plan', 'auto'], { label: 'Claude' })],
    })
    expect(await defaultNotifyHarness.actions.spawnShortcutReview(parent)).toBeNull()
    expect(await defaultNotifyHarness.actions.spawnSideChat(parent, 'Quick question')).toBeNull()
    expect(defaultNotifyHarness.request).not.toHaveBeenCalled()
    expect(defaultNotifyHarness.notices).toEqual([
      { message: 'No role is assigned to Review changes. Assign one in Settings → Roles.', tone: 'error' },
      { message: 'No role is assigned to /btw. Assign one in Settings → Roles.', tone: 'error' },
    ])
  })

  it('notifies clearly when a writable /btw shortcut role runs', async () => {
    const parent = makeAgent({ id: 'p1', provider: 'claude', model: 'claude-default' })
    const writableBtw: ConfiguredAgentRole = {
      id: 'r-btw-rw',
      name: 'helper-rw',
      provider: 'claude',
      shortcut: 'btw',
      workspace: 'shared',
      modeId: 'acceptEdits',
    }
    const h = createHarness({
      providers: [
        makeProvider('claude', 'claude', 'auto', ['default', 'acceptEdits', 'plan', 'auto'], {
          label: 'Claude',
          signedIn: true,
          roles: [writableBtw],
        }),
      ],
      request: async () => ({ agent: rawAgent('w-btw-rw', { provider: 'claude', parentId: 'p1' }) }),
    })
    const worker = await h.actions.spawnSideChat(parent, 'Fix typo')
    expect(worker?.id).toBe('w-btw-rw')
    expect(h.notices.at(-1)).toEqual({ message: 'Started @helper-rw (acceptEdits) in Claude', tone: undefined })
  })
})
