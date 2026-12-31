import { describe, expect, it } from 'vitest'
import {
  agentOf,
  agentRolesOf,
  autoResolveSecondsLeft,
  boardOf,
  bubbledPendingOf,
  isBusyOrWaiting,
  isSupervisedWorker,
  isWaitingOnWorkers,
  isWorkerActionableForApply,
  isWorkerFailureBreakerTripped,
  permissionOf,
  type Provider,
  providerAliasBadge,
  providerFamily,
  providerHasFamilySiblings,
  providerOf,
  providerTrailOf,
  supervisedWorkersOf,
  workerExecutionReason,
  workerFailureLimitOf,
  workerOutcome,
} from './model'

describe('providerOf and providerFamily', () => {
  it('reads explicit family and signedIn from snapshot and falls back to id prefix', () => {
    const custom = providerOf({
      provider: 'work',
      family: 'antigravity',
      label: 'Work',
      status: 'ready',
      enabled: true,
      signedIn: true,
      models: [],
      modes: [],
    })
    const loggedOut = providerOf({
      provider: 'codex',
      family: 'codex',
      label: 'Codex',
      status: 'ready',
      enabled: true,
      signedIn: false,
      models: [],
      modes: [],
    })
    expect(custom?.family).toBe('antigravity')
    expect(custom?.signedIn).toBe(true)
    expect(loggedOut?.signedIn).toBe(false)
    expect(providerFamily('work', custom ? [custom] : [])).toBe('antigravity')
    expect(providerFamily('antigravity-personal')).toBe('antigravity')
    expect(providerFamily('claude_work')).toBe('claude')
  })

  it('reads the plan its account is on, with only a secure link to raise it', () => {
    const on = (plan: unknown) => providerOf({ provider: 'work', status: 'ready', plan })?.plan
    expect(
      on({ name: 'Antigravity Starter Quota', id: 'free-tier', upgradeUri: 'https://antigravity.google/g1-upgrade' }),
    ).toEqual({
      name: 'Antigravity Starter Quota',
      id: 'free-tier',
      upgradeUri: 'https://antigravity.google/g1-upgrade',
    })
    expect(on({ name: 'Pro', upgradeUri: 'javascript:alert(1)' })).toEqual({ name: 'Pro' })
    expect(on({ id: 'free-tier' })).toBeUndefined()
    expect(on(undefined)).toBeUndefined()
  })

  it('parses optional Model.isMain and Provider.catalogClientVersion from snapshot', () => {
    const claude = providerOf({
      provider: 'claude',
      family: 'claude',
      status: 'ready',
      models: [
        { id: 'claude-opus-4-6', label: 'Opus 4.6', isDefault: true, isMain: true },
        { id: 'claude-sonnet-4-0', label: 'Sonnet 4.0', isDefault: false, isMain: false },
        { id: 'custom-model', label: 'Custom', isMain: 'yes' },
      ],
      modes: [],
    })
    expect(claude?.models[0]?.isMain).toBe(true)
    expect(claude?.models[1]?.isMain).toBe(false)
    expect('isMain' in (claude?.models[2] ?? {})).toBe(false)
    expect('catalogClientVersion' in (claude ?? {})).toBe(false)

    const codex = providerOf({
      provider: 'codex',
      family: 'codex',
      status: 'ready',
      catalogClientVersion: '0.171.0',
      models: [],
      modes: [],
    })
    expect(codex?.catalogClientVersion).toBe('0.171.0')

    const emptyCatalog = providerOf({
      provider: 'codex-2',
      family: 'codex',
      status: 'ready',
      catalogClientVersion: '',
      models: [],
      modes: [],
    })
    expect('catalogClientVersion' in (emptyCatalog ?? {})).toBe(false)
  })

  it('parses capabilities.experiments when present and omits it when absent', () => {
    const withExp = providerOf({
      provider: 'codex',
      family: 'codex',
      status: 'ready',
      capabilities: {
        canRewindConversation: true,
        canRewindFiles: false,
        experiments: {
          supportsPromptSuggestions: true,
          defaultPromptSuggestions: false,
          supportsBackgroundCompaction: true,
          supportsHabits: true,
        },
      },
    })
    expect(withExp?.capabilities?.experiments).toEqual({
      supportsPromptSuggestions: true,
      defaultPromptSuggestions: false,
      supportsBackgroundCompaction: true,
      supportsHabits: true,
    })

    const withoutExp = providerOf({
      provider: 'legacy',
      family: 'claude',
      status: 'ready',
      capabilities: { canRewindConversation: true },
    })
    expect(withoutExp?.capabilities?.experiments).toBeUndefined()
  })
})

describe('permissionOf', () => {
  it('preserves structured detail, detailType, warning, and PascalCase summaries', () => {
    const perm = permissionOf({
      id: 'p1',
      kind: 'tool',
      name: 'edit_file',
      warning: 'Outside workspace',
      input: { Path: '/w/app.ts', Target: 'a', Replacement: 'b' },
      detail: {
        type: 'edit',
        filePath: '/w/app.ts',
        unifiedDiff: '@@ -1 +1 @@\n-a\n+b\n',
        addedLines: 1,
        removedLines: 1,
      },
      actions: [{ id: 'allow', label: 'Allow', behavior: 'allow' }],
    })
    expect(perm).toMatchObject({
      id: 'p1',
      kind: 'tool',
      title: 'edit_file',
      description: '/w/app.ts',
      detailType: 'edit',
      warning: 'Outside workspace',
    })
    expect(perm?.detail?.unifiedDiff).toContain('-a\n+b')
  })

  it('summarizes PascalCase CommandLine when description is absent', () => {
    const perm = permissionOf({
      id: 'p2',
      kind: 'tool',
      name: 'run_command',
      input: { CommandLine: 'npm test', Cwd: '/w' },
      detail: { type: 'shell', command: 'npm test', cwd: '/w' },
      actions: [],
    })
    expect(perm?.description).toBe('npm test')
    expect(perm?.detailType).toBe('shell')
  })
})

describe('agentOf', () => {
  it('parses additionalDirectories and provider features', () => {
    const agent = agentOf({
      id: 'a1',
      provider: 'antigravity',
      cwd: '/w/app',
      additionalDirectories: ['/w/shared', '  ', '/w/docs'],
      features: [{ id: 'sandbox', label: 'Sandbox', type: 'toggle', value: true, options: [] }],
    })
    expect(agent?.additionalDirectories).toEqual(['/w/shared', '/w/docs'])
    expect(agent?.features).toEqual([
      { id: 'sandbox', label: 'Sandbox', description: '', type: 'toggle', value: true, options: [] },
    ])
  })

  it('parses orchestration lineage, segments, and bubbles supervised worker permissions', () => {
    const parent = agentOf({
      id: 'p1',
      provider: 'codex',
      cwd: '/w/app',
      segments: [{ provider: 'claude', model: 'claude-opus-4-6', endedAt: '2026-12-03T00:00:00Z', summary: 'Planned' }],
      collaborationStopped: true,
      consecutiveWorkerFailures: 2,
      pendingInboxCount: 1,
      waitingOnWorkers: 2,
      orchStats: { totalWorkers: 2, activeWorkers: 1, totalCostUsd: 0.24, totalDurationMs: 42_000 },
    })!
    const worker = agentOf({
      id: 'w1',
      parentAgentId: 'p1',
      provider: 'claude',
      cwd: '/w/wt',
      lineage: {
        parentAgentId: 'p1',
        rootAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        isolation: 'worktree',
        depth: 1,
        label: 'backend',
        diffStat: { additions: 12, deletions: 3, files: ['src/a.ts'] },
      },
      pendingPermissions: [{ id: 'perm-1', kind: 'tool', name: 'bash', actions: [] }],
    })!
    const promoted = agentOf({
      id: 'w2',
      parentAgentId: 'p1',
      provider: 'codex',
      cwd: '/w/app',
      lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'promoted', isolation: 'shared-readonly' },
    })!
    expect(parent.segments).toHaveLength(1)
    expect(parent.collaborationStopped).toBe(true)
    expect(parent.consecutiveWorkerFailures).toBe(2)
    expect(parent.pendingInboxCount).toBe(1)
    expect(parent.waitingOnWorkers).toBe(2)
    expect(parent.orchStats).toEqual({
      totalWorkers: 2,
      activeWorkers: 1,
      totalCostUsd: 0.24,
      totalDurationMs: 42_000,
    })
    expect(worker.orchStats).toBeUndefined()
    expect(isSupervisedWorker(worker)).toBe(true)
    expect(isSupervisedWorker(promoted)).toBe(false)
    const map = { p1: parent, w1: worker, w2: promoted }
    expect(supervisedWorkersOf(map, 'p1').map((a) => a.id)).toEqual(['w1', 'w2'])
    expect(bubbledPendingOf(map, 'p1')).toMatchObject([
      { agent: { id: 'w1' }, permission: { id: 'perm-1' }, fromWorker: true },
    ])
    expect(bubbledPendingOf(map, 'p1', 'w1')).toEqual([])
    expect(providerTrailOf(parent)).toEqual([
      { provider: 'claude', model: 'claude-opus-4-6' },
      { provider: 'codex', model: undefined },
    ])
  })

  it('supervisedWorkersOf and bubbledPendingOf traverse nested grandchildren safely without crossing promoted threads or cycles', () => {
    const root = agentOf({ id: 'r1', provider: 'claude', cwd: '/repo', createdAt: '2026-12-04T00:00:00Z' })!
    const child = agentOf({
      id: 'c1',
      parentAgentId: 'r1',
      provider: 'codex',
      cwd: '/repo',
      createdAt: '2026-12-04T00:01:00Z',
      lineage: { parentAgentId: 'r1', rootAgentId: 'r1', role: 'worker', visibility: 'supervised', depth: 1 },
    })!
    const grandchild = agentOf({
      id: 'g1',
      parentAgentId: 'c1',
      provider: 'gemini',
      cwd: '/repo',
      createdAt: '2026-12-04T00:02:00Z',
      lineage: { parentAgentId: 'c1', rootAgentId: 'r1', role: 'reviewer', visibility: 'supervised', depth: 2 },
      pendingPermissions: [{ id: 'perm-g1', kind: 'tool', name: 'read', actions: [] }],
    })!
    const promoted = agentOf({
      id: 'pr1',
      parentAgentId: 'r1',
      provider: 'codex',
      cwd: '/repo',
      createdAt: '2026-12-04T00:03:00Z',
      lineage: { parentAgentId: 'r1', rootAgentId: 'r1', role: 'worker', visibility: 'promoted', depth: 1 },
    })!
    const promotedChild = agentOf({
      id: 'pr1-child',
      parentAgentId: 'pr1',
      provider: 'claude',
      cwd: '/repo',
      createdAt: '2026-12-04T00:04:00Z',
      lineage: { parentAgentId: 'pr1', rootAgentId: 'r1', role: 'worker', visibility: 'supervised', depth: 2 },
      pendingPermissions: [{ id: 'perm-pr-child', kind: 'tool', name: 'bash', actions: [] }],
    })!
    const cyclic = agentOf({
      id: 'cyc',
      parentAgentId: 'g1',
      provider: 'claude',
      cwd: '/repo',
      createdAt: '2026-12-04T00:05:00Z',
      lineage: { parentAgentId: 'g1', rootAgentId: 'r1', role: 'worker', visibility: 'supervised', depth: 3 },
    })!
    const cyclicRoot = { ...root, parentId: 'cyc' }

    const map = { r1: cyclicRoot, c1: child, g1: grandchild, pr1: promoted, 'pr1-child': promotedChild, cyc: cyclic }
    expect(supervisedWorkersOf(map, 'r1').map((a) => a.id)).toEqual(['c1', 'g1', 'pr1', 'cyc'])
    expect(bubbledPendingOf(map, 'r1')).toMatchObject([
      { agent: { id: 'g1' }, permission: { id: 'perm-g1' }, fromWorker: true },
    ])
    expect(bubbledPendingOf(map, 'r1', 'g1')).toEqual([])
  })

  it('providerTrailOf collapses consecutive duplicate providers while preserving handoff order', () => {
    const a = agentOf({
      id: 'p2',
      provider: 'gemini',
      model: 'gemini-2.5-pro',
      cwd: '/w/app',
      segments: [
        { provider: 'claude', model: 'claude-sonnet-4-6', endedAt: '2026-12-03T00:00:00Z' },
        { provider: 'claude', model: 'claude-opus-4-6', endedAt: '2026-12-03T00:01:00Z' },
        { provider: 'codex', model: 'gpt-5.4', endedAt: '2026-12-03T00:02:00Z' },
      ],
    })!
    expect(providerTrailOf(a)).toEqual([
      { provider: 'claude', model: 'claude-opus-4-6' },
      { provider: 'codex', model: 'gpt-5.4' },
      { provider: 'gemini', model: 'gemini-2.5-pro' },
    ])
  })

  it('parses isolated-dir lineage fields, fromDirty, artifacts, and CollabBoard records', () => {
    const worker = agentOf({
      id: 'w-iso',
      parentAgentId: 'root-1',
      provider: 'codex',
      cwd: '/home/boards/root-1/runs/w-iso',
      lineage: {
        parentAgentId: 'root-1',
        rootAgentId: 'root-1',
        role: 'worker',
        visibility: 'supervised',
        isolation: 'isolated-dir',
        runDir: '/home/boards/root-1/runs/w-iso',
        workspaceDir: '/docs/research',
        fromDirty: true,
        artifacts: [{ relativePath: 'report.md', sizeBytes: 512, modifiedAt: '2026-12-04T00:00:00Z' }],
      },
    })!
    expect(worker.lineage?.isolation).toBe('isolated-dir')
    expect(worker.lineage?.runDir).toBe('/home/boards/root-1/runs/w-iso')
    expect(worker.lineage?.workspaceDir).toBe('/docs/research')
    expect(worker.lineage?.fromDirty).toBe(true)
    expect(worker.lineage?.artifacts).toEqual([
      { relativePath: 'report.md', sizeBytes: 512, modifiedAt: '2026-12-04T00:00:00Z' },
    ])

    const board = boardOf({
      id: 'root-1',
      workspaceDir: '/docs/research',
      createdAt: '2026-12-04T00:00:00Z',
      items: [
        {
          id: 'item-1',
          kind: 'verdict',
          title: 'Architecture Review',
          summary: 'Looks solid overall',
          path: 'shared/item-1-architecture-review.md',
          authorAgentId: 'w-iso',
          provider: 'codex',
          model: 'gpt-6-astra',
          sizeBytes: 1280,
          createdAt: '2026-12-04T00:01:00Z',
        },
      ],
    })
    expect(board).toMatchObject({
      id: 'root-1',
      workspaceDir: '/docs/research',
      items: [
        {
          id: 'item-1',
          kind: 'verdict',
          title: 'Architecture Review',
          sizeBytes: 1280,
        },
      ],
    })
  })

  it('parses lineage.appliedPaths for partial worker applies', () => {
    const a = agentOf({
      id: 'w-partial',
      provider: 'codex',
      cwd: '/tmp/wt',
      status: 'idle',
      lineage: {
        parentAgentId: 'root-1',
        rootAgentId: 'root-1',
        role: 'worker',
        isolation: 'worktree',
        appliedPaths: ['src/a.ts', 42, 'src/b.ts'],
        routeReason: 'different_family · highest remaining quota (82%)',
      },
    })
    expect(a?.lineage?.appliedPaths).toEqual(['src/a.ts', 'src/b.ts'])
    expect(a?.lineage?.appliedAt).toBeUndefined()
    expect(a?.lineage?.routeReason).toBe('different_family · highest remaining quota (82%)')
  })

  it('consumes the backend workerState projection before legacy lineage fallbacks', () => {
    const worker = agentOf({
      id: 'w-state',
      provider: 'codex',
      cwd: '/tmp/wt',
      status: 'idle',
      lineage: {
        parentAgentId: 'root-1',
        role: 'worker',
        visibility: 'supervised',
        isolation: 'worktree',
        outcome: 'completed',
        diffStat: { files: ['src/a.ts'], additions: 1, deletions: 0 },
      },
      workerState: {
        phase: 'interrupted',
        interruption: { code: 'policy_denied', message: 'Use permitted read tools' },
        deliverable: { kind: 'worktree', owner: 'user', actionable: true },
        capabilities: { canRetrySamePolicy: false, canChangeModeLive: false },
      },
    })
    expect(worker).toBeTruthy()
    expect(workerOutcome(worker!)).toBe('interrupted')
    expect(workerExecutionReason(worker!)).toBe('Use permitted read tools')
    expect(isWorkerActionableForApply(worker!)).toBe(true)

    const fallbackToExecution = agentOf({
      id: 'w-exec',
      provider: 'codex',
      cwd: '/tmp/wt',
      status: 'idle',
      workerState: { phase: 'unknown' },
      execution: { phase: 'recovering' },
    })!
    expect(workerOutcome(fallbackToExecution)).toBe('running')
    expect(workerOutcome({ ...fallbackToExecution, execution: { phase: 'canceled' } })).toBe('canceled')
    expect(workerOutcome({ ...fallbackToExecution, execution: { phase: 'waiting' } })).toBe('waiting')
  })

  it('parses worker projection activity, lastFailure, and queuedFollowups cleanly', () => {
    const worker = agentOf({
      id: 'w-proj',
      provider: 'codex',
      cwd: '/tmp/wt',
      status: 'error',
      queuedFollowups: 2,
      activity: {
        toolCallCount: 4,
        hasAssistantText: false,
        runningTool: { name: 'shell', status: 'running', target: 'cargo test' },
        lastTool: { name: 'read', status: 'completed', target: 'src/lib.rs' },
        silentSecs: 12,
      },
      lastFailure: {
        reason: 'usage_limit',
        retryable: true,
        detail: 'Rate limit reached',
        at: '2026-12-26T01:00:00Z',
        resetAt: '2026-12-26T12:00:00Z',
      },
      workerState: {
        phase: 'failed',
        queuedFollowups: 2,
        activity: { silentSecs: 12 },
        lastFailure: {
          reason: 'usage_limit',
          retryable: true,
          detail: 'Rate limit reached',
          resetAt: '2026-12-26T12:00:00Z',
        },
      },
    })!
    expect(worker.queuedFollowups).toBe(2)
    expect(worker.activity).toEqual({
      toolCallCount: 4,
      hasAssistantText: false,
      runningTool: { name: 'shell', status: 'running', target: 'cargo test' },
      lastTool: { name: 'read', status: 'completed', target: 'src/lib.rs' },
      silentSecs: 12,
    })
    expect(worker.lastFailure).toEqual({
      reason: 'usage_limit',
      retryable: true,
      detail: 'Rate limit reached',
      at: '2026-12-26T01:00:00Z',
      resetAt: '2026-12-26T12:00:00Z',
    })
    expect(worker.workerState?.queuedFollowups).toBe(2)
    expect(worker.workerState?.activity).toEqual({ silentSecs: 12 })
    expect(workerExecutionReason(worker)).toBe('Rate limit reached')
  })
})

describe('isWaitingOnWorkers, isBusyOrWaiting, and isWorkerActionableForApply', () => {
  it('classifies waiting and busy states from waitingOnWorkers, execution phase, status, and archived', () => {
    const idle = agentOf({ id: 'p1', provider: 'claude', cwd: '/w', status: 'idle' })!
    const running = { ...idle, status: 'running' }
    const initializing = { ...idle, status: 'initializing' }
    const waitingCount = { ...idle, waitingOnWorkers: 2 }
    const waitingPhase = { ...idle, execution: { phase: 'waiting' } }
    const archivedWaiting = { ...waitingCount, archived: true }
    const archivedPhase = { ...waitingPhase, archived: true }

    expect(isWaitingOnWorkers(idle)).toBe(false)
    expect(isBusyOrWaiting(idle)).toBe(false)
    expect(isWaitingOnWorkers(running)).toBe(false)
    expect(isBusyOrWaiting(running)).toBe(true)
    expect(isBusyOrWaiting(initializing)).toBe(true)
    expect(isWaitingOnWorkers(waitingCount)).toBe(true)
    expect(isBusyOrWaiting(waitingCount)).toBe(true)
    expect(isWaitingOnWorkers(waitingPhase)).toBe(true)
    expect(isBusyOrWaiting(waitingPhase)).toBe(true)
    expect(isWaitingOnWorkers(archivedWaiting)).toBe(false)
    expect(isBusyOrWaiting(archivedWaiting)).toBe(false)
    expect(isWaitingOnWorkers(archivedPhase)).toBe(false)
  })

  it('trusts canonical workerState.deliverable.actionable while gating archived, running, and settled workers', () => {
    const worker = agentOf({
      id: 'w1',
      parentAgentId: 'p1',
      provider: 'codex',
      cwd: '/w/wt',
      status: 'idle',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        isolation: 'worktree',
        managedBy: 'agent',
        notifyParent: true,
        diffStat: { additions: 10, deletions: 2, files: ['src/a.ts'] },
      },
      workerState: {
        deliverable: { kind: 'worktree', owner: 'user', actionable: true },
      },
    })!

    expect(isWorkerActionableForApply(worker)).toBe(true)
    expect(isWorkerActionableForApply({ ...worker, workerState: undefined })).toBe(false)
    expect(
      isWorkerActionableForApply({
        ...worker,
        workerState: { deliverable: { kind: 'worktree', owner: 'agent', actionable: false } },
      }),
    ).toBe(false)
    expect(
      isWorkerActionableForApply({
        ...worker,
        workerState: { deliverable: { kind: 'worktree', owner: 'agent', actionable: true } },
      }),
    ).toBe(true)
    expect(isWorkerActionableForApply({ ...worker, archived: true })).toBe(false)
    expect(isWorkerActionableForApply({ ...worker, status: 'running' })).toBe(false)
    expect(isWorkerActionableForApply({ ...worker, status: 'initializing' })).toBe(false)
    expect(
      isWorkerActionableForApply({
        ...worker,
        lineage: { ...worker.lineage, appliedAt: '2026-12-26T12:00:00Z' },
      }),
    ).toBe(false)
    expect(
      isWorkerActionableForApply({
        ...worker,
        lineage: { ...worker.lineage, settledAt: '2026-12-26T12:00:00Z' },
      }),
    ).toBe(false)
    expect(
      isWorkerActionableForApply({
        ...worker,
        lineage: { ...worker.lineage, worktreeRemoved: true },
      }),
    ).toBe(false)
  })
})

describe('providerAliasBadge and providerHasFamilySiblings', () => {
  const p = (id: string, family: string, label: string, enabled = true): Provider => ({
    id,
    family,
    label,
    status: 'ready',
    enabled,
    models: [],
    modes: [],
  })

  it('returns undefined when a provider is the only enabled member of its family', () => {
    const list = [p('codex', 'codex', 'Codex'), p('antigravity', 'antigravity', 'Antigravity')]
    expect(providerHasFamilySiblings('codex', list)).toBe(false)
    expect(providerAliasBadge('codex', list)).toBeUndefined()
    expect(providerAliasBadge('antigravity', list)).toBeUndefined()
  })

  it('takes the first 2 uppercase chars (or 1 CJK char) when >= 2 providers share the same family', () => {
    const list = [
      p('codex', 'codex', 'Codex'),
      p('antigravity', 'antigravity', 'Antigravity'),
      p('bo', 'antigravity', 'Bo'),
      p('cn', 'antigravity', '公司号'),
    ]
    expect(providerAliasBadge('codex', list)).toBeUndefined()
    expect(providerAliasBadge('antigravity', list)).toBe('AN')
    expect(providerAliasBadge('bo', list)).toBe('BO')
    expect(providerAliasBadge('cn', list)).toBe('公')
  })

  it('resolves collisions deterministically when siblings share the same first 2 letters', () => {
    const list = [
      p('claude', 'claude', 'Claude Code'),
      p('claude-work', 'claude', 'Claude Work'),
      p('claude-2', 'claude', 'Claude 2'),
      p('claude-world', 'claude', 'Claude World'),
    ]
    expect(providerAliasBadge('claude', list)).toBe('CL')
    expect(providerAliasBadge('claude-work', list)).toBe('CW')
    expect(providerAliasBadge('claude-2', list)).toBe('C2')
    const world = providerAliasBadge('claude-world', list)
    expect(world).toBeTruthy()
    expect(new Set(['CL', 'CW', 'C2', world]).size).toBe(4)
  })
})

describe('autoResolveSecondsLeft', () => {
  const asked = permissionOf({ id: 'q', kind: 'question', autoResolveAt: 120_000 })!
  it('reads when a question goes on without an answer', () => {
    expect(asked.autoResolveAt).toBe(120_000)
    expect(permissionOf({ id: 'q', kind: 'question' })!.autoResolveAt).toBeUndefined()
  })
  it('counts down only in the last minute, as Codex does', () => {
    expect(autoResolveSecondsLeft(asked, 0)).toBeUndefined()
    expect(autoResolveSecondsLeft(asked, 59_999)).toBeUndefined()
    expect(autoResolveSecondsLeft(asked, 60_000)).toBe(60)
    expect(autoResolveSecondsLeft(asked, 119_001)).toBe(1)
    expect(autoResolveSecondsLeft(asked, 130_000)).toBe(0)
  })
  it('does not count down a question that waits', () => {
    expect(autoResolveSecondsLeft({ ...asked, autoResolveAt: undefined }, 119_000)).toBeUndefined()
  })
})

describe('agentRolesOf', () => {
  it('parses workspace, context, and shortcut while ignoring legacy notifyParent and keeping unset fields absent', () => {
    const parsed = agentRolesOf([
      {
        id: 'r-review',
        name: 'reviewer',
        provider: 'codex',
        icon: '🔍',
        description: 'Review code',
        instructions: 'Check regressions',
        model: 'gpt-5.4',
        modeId: 'read-only',
        thinkingOptionId: 'xhigh',
        workspace: 'shared',
        context: 'diff',
        notifyParent: true,
        shortcut: 'review',
      },
      {
        id: 'r-btw',
        name: 'side',
        provider: 'claude',
        workspace: 'isolated',
        context: 'fork',
        notifyParent: false,
        shortcut: 'btw',
      },
      {
        id: 'r-legacy',
        name: 'helper',
        provider: 'codex',
        icon: '',
        description: '',
        model: '',
      },
    ])

    expect(parsed).toEqual([
      {
        id: 'r-review',
        name: 'reviewer',
        provider: 'codex',
        icon: '🔍',
        description: 'Review code',
        instructions: 'Check regressions',
        model: 'gpt-5.4',
        modeId: 'read-only',
        thinkingOptionId: 'xhigh',
        workspace: 'shared',
        context: 'diff',
        shortcut: 'review',
      },
      {
        id: 'r-btw',
        name: 'side',
        provider: 'claude',
        workspace: 'isolated',
        context: 'fork',
        shortcut: 'btw',
      },
      {
        id: 'r-legacy',
        name: 'helper',
        provider: 'codex',
      },
    ])
    expect('notifyParent' in parsed[0]).toBe(false)
    expect('notifyParent' in parsed[1]).toBe(false)
    expect('workspace' in parsed[2]).toBe(false)
    expect('context' in parsed[2]).toBe(false)
    expect('notifyParent' in parsed[2]).toBe(false)
    expect('shortcut' in parsed[2]).toBe(false)
    expect('model' in parsed[2]).toBe(false)
  })

  it('drops invalid entries and ignores unknown optional field values', () => {
    expect(agentRolesOf(null)).toEqual([])
    expect(agentRolesOf('invalid')).toEqual([])

    const parsed = agentRolesOf([
      { id: '', name: 'empty', provider: 'codex' },
      { id: 'r1', name: 'clean-role', provider: 'codex', context: 'clean', workspace: 'shared' },
      { id: 'r2', name: 'brief-role', provider: 'codex', context: 'brief' },
      {
        id: 'r3',
        name: 'invalid-fields',
        provider: 'claude',
        workspace: 'worktree',
        context: 'summary',
        notifyParent: 'true',
        shortcut: 'plan',
      },
    ])

    expect(parsed).toEqual([
      { id: 'r1', name: 'clean-role', provider: 'codex', context: 'clean', workspace: 'shared' },
      { id: 'r2', name: 'brief-role', provider: 'codex', context: 'brief' },
      { id: 'r3', name: 'invalid-fields', provider: 'claude' },
    ])
    expect('workspace' in parsed[2]).toBe(false)
    expect('context' in parsed[2]).toBe(false)
    expect('notifyParent' in parsed[2]).toBe(false)
    expect('shortcut' in parsed[2]).toBe(false)
  })

  it('propagates extended role fields through providerOf without legacy notifyParent', () => {
    const provider = providerOf({
      provider: 'codex',
      status: 'ready',
      roles: [
        {
          id: 'r1',
          name: 'reviewer',
          provider: 'codex',
          workspace: 'shared',
          context: 'diff',
          notifyParent: true,
          shortcut: 'review',
        },
      ],
    })
    expect(provider?.roles).toEqual([
      {
        id: 'r1',
        name: 'reviewer',
        provider: 'codex',
        workspace: 'shared',
        context: 'diff',
        shortcut: 'review',
      },
    ])
  })
})

describe('workerFailureLimit and isWorkerFailureBreakerTripped', () => {
  it('parses valid positive integer workerFailureLimit and ignores unset or invalid values', () => {
    const custom = agentOf({
      id: 'p-custom',
      provider: 'codex',
      cwd: '/w',
      consecutiveWorkerFailures: 3,
      workerFailureLimit: 5,
    })!
    expect(custom.workerFailureLimit).toBe(5)
    expect(workerFailureLimitOf(custom)).toBe(5)
    expect(isWorkerFailureBreakerTripped(custom)).toBe(false)
    expect(isWorkerFailureBreakerTripped({ ...custom, consecutiveWorkerFailures: 5 })).toBe(true)

    const legacy = agentOf({
      id: 'p-legacy',
      provider: 'codex',
      cwd: '/w',
      consecutiveWorkerFailures: 3,
    })!
    expect('workerFailureLimit' in legacy).toBe(false)
    expect(workerFailureLimitOf(legacy)).toBe(3)
    expect(isWorkerFailureBreakerTripped(legacy)).toBe(true)
    expect(isWorkerFailureBreakerTripped({ ...legacy, consecutiveWorkerFailures: 2 })).toBe(false)

    for (const bad of [0, -2, 2.5, '5', null]) {
      const parsed = agentOf({
        id: 'p-bad',
        provider: 'codex',
        cwd: '/w',
        workerFailureLimit: bad,
      })!
      expect('workerFailureLimit' in parsed).toBe(false)
      expect(workerFailureLimitOf(parsed)).toBe(3)
      expect(isWorkerFailureBreakerTripped(parsed)).toBe(false)
    }

    expect(isWorkerFailureBreakerTripped({ consecutiveWorkerFailures: 0, workerFailureLimit: 0 })).toBe(false)
    expect(isWorkerFailureBreakerTripped({ consecutiveWorkerFailures: 1, workerFailureLimit: 1 })).toBe(true)
    expect(isWorkerFailureBreakerTripped({ consecutiveWorkerFailures: 0, workerFailureLimit: 1 })).toBe(false)
  })
})
