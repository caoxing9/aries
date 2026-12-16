import { describe, expect, it } from 'vitest'
import type { Subagent } from './conversation'
import { agentOf, type Agent, permissionOf } from './model'
import {
  childDotStatus,
  childKey,
  childOrigin,
  childOutcome,
  childTitle,
  mergeUnifiedChildren,
  nativeOrigin,
  nativeSubagentSubtitle,
  resolvePanelSelectedChild,
  summarizeUnifiedChildren,
  unifiedSiblingsForPanel,
  workerOrigin,
} from './subagents'

function mkAgent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    ...agentOf({ id, provider: 'claude', title: id, cwd: '/tmp/repo' })!,
    workspaceId: 'ws-1',
    createdAt: '2026-12-15T10:00:00.000Z',
    updatedAt: '2026-12-15T10:00:00.000Z',
    ...overrides,
  }
}

function mkSub(id: string, overrides: Partial<Subagent> = {}): Subagent {
  return {
    id,
    parentId: 'p1',
    title: id,
    subtitle: '',
    status: 'completed',
    ...overrides,
  }
}

describe('subagents unified child model', () => {
  it('merges supervised workers and native sub-agents sorted by urgency', () => {
    const parent = mkAgent('p1', { provider: 'claude' })
    const doneWorker = mkAgent('w-done', {
      provider: 'codex',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', label: 'Done worker' },
    })
    const runSub = mkSub('s-run', { title: 'Explore auth', status: 'running' })
    const waitWorker = mkAgent('w-wait', {
      provider: 'gemini',
      pending: [permissionOf({ id: 'perm-1', title: 'Run shell', kind: 'shell' })!],
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', label: 'Waiting worker' },
    })
    const doneSub = mkSub('s-done', { title: 'Done sub', status: 'completed' })

    const merged = mergeUnifiedChildren('p1', parent, [doneWorker, waitWorker], [doneSub, runSub])
    expect(merged.map(childKey)).toEqual(['worker:w-wait', 'native:s-run', 'worker:w-done', 'native:s-done'])
    expect(merged[1].provider).toBe('claude')
    expect(childTitle(merged[0])).toBe('Waiting worker')
    expect(childDotStatus(merged[0])).toBe('needs-you')
    expect(childOutcome(merged[1])).toBe('running')
  })

  it('strips swarm prefix cleanly from native subtitle', () => {
    expect(nativeSubagentSubtitle(mkSub('s1', { title: '@rev', subtitle: 'swarm · Review auth', swarm: true }))).toBe(
      'Review auth',
    )
    expect(nativeSubagentSubtitle(mkSub('s2', { title: 'Explore', subtitle: 'Explore' }))).toBe('')
  })

  it('summarizes counts and participant providers across workers and native sub-agents', () => {
    const parent = mkAgent('p1', { provider: 'claude' })
    const wtWorker = mkAgent('w1', {
      provider: 'codex',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        isolation: 'worktree',
        managedBy: 'user',
        diffStat: { additions: 12, deletions: 2, files: ['a.ts'] },
      },
    })
    const swarmSub = mkSub('s1', { title: '@rev-1', status: 'running', swarm: true })
    const summary = summarizeUnifiedChildren('p1', parent, [wtWorker], [swarmSub])

    expect(summary.totalCount).toBe(2)
    expect(summary.runningCount).toBe(1)
    expect(summary.actionableCount).toBe(1)
    expect(summary.liveOrActionable.map(childKey)).toEqual(['native:s1', 'worker:w1'])
    expect(summary.participantProviders).toEqual(['claude', 'codex'])
    expect(summary.featured && childKey(summary.featured)).toBe('native:s1')
  })

  it('scopes right-panel siblings cleanly while keeping live workers and native sub-agents reachable', () => {
    const parent = mkAgent('p1', { provider: 'claude' })
    const workers = [1, 2, 3, 4, 5].map((n) =>
      mkAgent(`w${n}`, {
        provider: 'codex',
        createdAt: `2026-12-15T10:0${n}:00.000Z`,
        status: n === 5 ? 'running' : 'idle',
        lineage: {
          parentAgentId: 'p1',
          role: 'worker',
          visibility: 'supervised',
          wakeGroupId: n <= 2 ? 'phase-1' : 'phase-2',
        },
      }),
    )
    const subs = [
      mkSub('s1', { title: 'Explore', status: 'completed' }),
      mkSub('s2', { title: 'Check', status: 'running' }),
    ]

    const siblings = unifiedSiblingsForPanel('p1', parent, workers, subs, {
      kind: 'worker',
      parentId: 'p1',
      id: 'w1',
    })
    // Phase 1 workers (w1, w2) + live worker (w5) + native subagents (s2, s1)
    expect(siblings.map(childKey)).toEqual(['worker:w1', 'worker:w2', 'worker:w5', 'native:s2', 'native:s1'])
  })

  it('derives clean single-badge visual provenance across native capabilities and standalone provider agents', () => {
    expect(nativeOrigin(mkSub('s1', { title: 'Explore' }))).toEqual({ nativeKind: 'subagent', badge: 'Native' })
    expect(nativeOrigin(mkSub('s2', { title: '@rev', swarm: true }))).toEqual({ nativeKind: 'swarm', badge: 'Swarm' })
    expect(workerOrigin(mkAgent('w1', { provider: 'codex' }), 'claude')).toEqual({})
    expect(workerOrigin(mkAgent('w2', { provider: 'claude' }), 'claude')).toEqual({ badge: 'Standalone' })
    expect(workerOrigin(mkAgent('w3', { provider: 'gemini', lineage: { role: 'reviewer' } }), 'claude')).toEqual({
      badge: 'Review',
    })
    expect(workerOrigin(mkAgent('w4', { provider: 'claude', lineage: { role: 'side' } }), 'claude')).toEqual({
      badge: 'Side chat',
    })
    expect(workerOrigin(mkAgent('w5', { provider: 'grok', lineage: { role: 'compare' } }), 'claude')).toEqual({
      badge: 'Compare',
    })
    const parent = mkAgent('p1', { provider: 'claude' })
    const merged = mergeUnifiedChildren(
      'p1',
      parent,
      [mkAgent('w-same', { parentId: 'p1', provider: 'claude' })],
      [mkSub('s-nat', { title: 'Explore' })],
    )
    expect(merged.map((c) => childOrigin(c, parent.provider))).toEqual([
      { badge: 'Standalone' },
      { nativeKind: 'subagent', badge: 'Native' },
    ])
  })

  it('tracks canceled children separately from completedCount and resolves panel selection consistently', () => {
    const parent = mkAgent('p1', { provider: 'claude' })
    const w1 = mkAgent('w1', {
      parentId: 'p1',
      provider: 'codex',
      status: 'idle',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', outcome: 'canceled' },
    })
    const w2 = mkAgent('w2', {
      parentId: 'p1',
      provider: 'gemini',
      status: 'running',
      lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised' },
    })
    const s1 = mkSub('s1', { title: 'Stopped sub', status: 'canceled' })
    const s2 = mkSub('s2', { title: 'Done sub', status: 'completed' })

    const sum = summarizeUnifiedChildren('p1', parent, [w1, w2], [s1, s2])
    expect(sum.canceledCount).toBe(2)
    expect(sum.completedCount).toBe(1)
    expect(sum.runningCount).toBe(1)

    // When a native subagent is explicitly opened, panel selection resolves to native (NOT fallback worker w2!)
    expect(resolvePanelSelectedChild('p1', parent, [w1, w2], [s1, s2], null, { parentId: 'p1', id: 's2' })).toEqual({
      kind: 'native',
      parentId: 'p1',
      id: 's2',
    })
    // When neither is explicitly selected, resolves to the highest-urgency child (running worker w2)
    expect(resolvePanelSelectedChild('p1', parent, [w1, w2], [s1, s2], null, null)).toEqual({
      kind: 'worker',
      parentId: 'p1',
      id: 'w2',
    })
  })
})
