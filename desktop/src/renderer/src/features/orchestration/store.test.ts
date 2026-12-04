import { describe, expect, it } from 'vitest'
import type { Agent, Provider } from '@aries/core/model'
import { defaultHandoffMode, defaultWorktreeMode, globalAttentionSummary, modeRank } from './store'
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
    expect(summary.doneConversations.map((a) => a.id)).toEqual(['top-done'])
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
