import { describe, expect, it } from 'vitest'
import {
  agentOf,
  boardOf,
  bubbledPendingOf,
  isSupervisedWorker,
  permissionOf,
  providerFamily,
  providerOf,
  providerSignedIn,
  providerTrailOf,
  supervisedWorkersOf,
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
    expect(custom && providerSignedIn(custom)).toBe(true)
    expect(loggedOut && providerSignedIn(loggedOut)).toBe(false)
    expect(providerFamily('work', custom ? [custom] : [])).toBe('antigravity')
    expect(providerFamily('antigravity-personal')).toBe('antigravity')
    expect(providerFamily('claude_work')).toBe('claude')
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
    // Excluding the worker currently visible in the docked right pane prevents duplicate cards.
    expect(bubbledPendingOf(map, 'p1', 'w1')).toEqual([])
    expect(providerTrailOf(parent)).toEqual([
      { provider: 'claude', model: 'claude-opus-4-6' },
      { provider: 'codex', model: undefined },
    ])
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
})
