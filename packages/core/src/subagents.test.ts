import { describe, expect, it } from 'vitest'
import type { Subagent } from './conversation'
import { agentOf, type Agent, permissionOf } from './model'
import {
  childDisplayParts,
  childDistinctBadge,
  childDotStatus,
  childKey,
  childNameContext,
  childOrigin,
  childOutcome,
  childRoleKey,
  childTitle,
  clampSidebarTreeMaxVisible,
  DEFAULT_SIDEBAR_TREE_MAX_VISIBLE,
  DEFAULT_SUBTASK_NAME_FORMAT,
  DEFAULT_SUBTASK_SORT_ORDER,
  formatChildDisplayName,
  formatChildName,
  formatChildNameSegments,
  indexUnifiedChildren,
  isSubtaskNameFormat,
  isSubtaskSortOrder,
  mergeUnifiedChildren,
  nativeOrigin,
  nativeSubagentSubtitle,
  normalizeChildTitle,
  normalizeSubtaskNameFormat,
  projectSubagentDock,
  resolvePanelSelectedChild,
  selectCollabHeaderChildren,
  selectInlineTrayChildren,
  selectSidebarTreeChildren,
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

    expect(resolvePanelSelectedChild('p1', parent, [w1, w2], [s1, s2], null, { parentId: 'p1', id: 's2' })).toEqual({
      kind: 'native',
      parentId: 'p1',
      id: 's2',
    })
    expect(resolvePanelSelectedChild('p1', parent, [w1, w2], [s1, s2], null, null)).toEqual({
      kind: 'worker',
      parentId: 'p1',
      id: 'w2',
    })
  })

  it('orders sidebar tree children by desc/asc sequence, clamps max-visible [1..15], and respects showCompleted', () => {
    const parent = mkAgent('p1', { provider: 'claude' })
    const workers = [1, 2, 3, 4, 5].map((n) =>
      mkAgent(`w${n}`, {
        provider: 'codex',
        createdAt: `2026-12-15T10:0${n}:00.000Z`,
        updatedAt: `2026-12-15T10:0${n}:30.000Z`,
        status: 'idle',
        lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', label: `Worker ${n}` },
      }),
    )
    const doneSub = mkSub('s-done', { title: 'Explore', status: 'completed' })
    const failedSub = mkSub('s-fail', { title: 'Broken', status: 'failed' })

    expect(DEFAULT_SIDEBAR_TREE_MAX_VISIBLE).toBe(5)
    expect(clampSidebarTreeMaxVisible(0)).toBe(1)
    expect(clampSidebarTreeMaxVisible(-4)).toBe(1)
    expect(clampSidebarTreeMaxVisible(12)).toBe(12)
    expect(clampSidebarTreeMaxVisible(99)).toBe(15)
    expect(clampSidebarTreeMaxVisible('bad')).toBe(5)
    expect(DEFAULT_SUBTASK_SORT_ORDER).toBe('asc')
    expect(isSubtaskSortOrder('desc')).toBe(true)
    expect(isSubtaskSortOrder('asc')).toBe(true)
    expect(isSubtaskSortOrder('random')).toBe(false)

    const asc = selectSidebarTreeChildren('p1', parent, workers, [doneSub, failedSub], {
      showCompleted: true,
      selectedChild: { kind: 'worker', parentId: 'p1', id: 'w5' },
    })
    expect(asc.totalCount).toBe(7)
    expect(asc.visible.map((c) => `${childKey(c)}#${c.seq}`)).toEqual([
      'worker:w1#1',
      'worker:w2#2',
      'worker:w3#3',
      'worker:w4#4',
      'worker:w5#5',
      'native:s-done#6',
      'native:s-fail#7',
    ])
    expect(asc.hasAttention).toBe(false)

    const desc = selectSidebarTreeChildren('p1', parent, workers, [doneSub, failedSub], {
      showCompleted: true,
      sortOrder: 'desc',
    })
    expect(desc.visible.map((c) => `${childKey(c)}#${c.seq}`)).toEqual([
      'native:s-fail#7',
      'native:s-done#6',
      'worker:w5#5',
      'worker:w4#4',
      'worker:w3#3',
      'worker:w2#2',
      'worker:w1#1',
    ])

    const hidden = selectSidebarTreeChildren('p1', parent, workers, [doneSub, failedSub], {
      showCompleted: false,
    })
    expect(hidden.totalCount).toBe(0)
    expect(hidden.visible).toEqual([])
    const hiddenWithSelected = selectSidebarTreeChildren('p1', parent, workers, [doneSub, failedSub], {
      showCompleted: false,
      selectedChild: { kind: 'worker', parentId: 'p1', id: 'w2' },
    })
    expect(hiddenWithSelected.visible.map(childKey)).toEqual(['worker:w2'])

    const liveWorkers = [1, 2, 3].map((n) =>
      mkAgent(`r${n}`, {
        provider: 'codex',
        status: 'running',
        createdAt: `2026-12-15T11:0${n}:00.000Z`,
        lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised' },
      }),
    )
    const liveDesc = selectSidebarTreeChildren('p1', parent, [workers[0], ...liveWorkers], [], {
      showCompleted: true,
      sortOrder: 'desc',
    })
    expect(liveDesc.visible.map(childKey)).toEqual(['worker:r3', 'worker:r2', 'worker:r1', 'worker:w1'])
    const liveAsc = selectSidebarTreeChildren('p1', parent, [workers[0], ...liveWorkers], [], {
      showCompleted: true,
      sortOrder: 'asc',
    })
    expect(liveAsc.visible.map(childKey)).toEqual(['worker:r1', 'worker:r2', 'worker:r3', 'worker:w1'])
    expect(liveDesc.runningCount).toBe(3)
    expect(liveDesc.hasAttention).toBe(true)
  })

  it('controls Desktop inline tray and Mobile collab header consistently via showCompleted', () => {
    const parent = mkAgent('p1', { provider: 'claude' })
    const doneWorker = mkAgent('w-done', {
      provider: 'codex',
      status: 'idle',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised' },
    })
    const runWorker = mkAgent('w-run', {
      provider: 'gemini',
      status: 'running',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised' },
    })
    const failedSub = mkSub('s-fail', { title: 'Failed check', status: 'failed' })

    const settledOnly = summarizeUnifiedChildren('p1', parent, [doneWorker], [])
    expect(selectInlineTrayChildren(settledOnly, true)).toEqual({
      children: settledOnly.all,
      visible: true,
    })
    expect(selectInlineTrayChildren(settledOnly, false)).toEqual({
      children: [],
      visible: false,
    })
    expect(selectCollabHeaderChildren(settledOnly, true).children.map(childKey)).toEqual(['worker:w-done'])
    expect(selectCollabHeaderChildren(settledOnly, false)).toEqual({
      children: [],
      featured: undefined,
      hasFailed: false,
      participantProviders: [],
    })

    const oneLive = summarizeUnifiedChildren('p1', parent, [runWorker], [])
    expect(selectInlineTrayChildren(oneLive, true).visible).toBe(false)
    expect(selectInlineTrayChildren(oneLive, false).visible).toBe(false)
    expect(selectCollabHeaderChildren(oneLive, false).children.map(childKey)).toEqual(['worker:w-run'])

    const mixed = summarizeUnifiedChildren('p1', parent, [runWorker], [failedSub])
    const headerShown = selectCollabHeaderChildren(mixed, true)
    expect(headerShown.hasFailed).toBe(true)
    expect(headerShown.participantProviders).toEqual(['gemini', 'claude'])
    const headerHidden = selectCollabHeaderChildren(mixed, false)
    expect(headerHidden.children.map(childKey)).toEqual(['worker:w-run'])
    expect(headerHidden.hasFailed).toBe(false)
    expect(headerHidden.participantProviders).toEqual(['gemini'])

    const olderDone = mkAgent('w-old', {
      provider: 'codex',
      status: 'idle',
      createdAt: '2026-12-15T10:01:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', outcome: 'completed' },
    })
    const newerDone = mkAgent('w-new', {
      provider: 'gemini',
      status: 'idle',
      createdAt: '2026-12-15T10:02:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', outcome: 'completed' },
    })
    const headerAsc = selectCollabHeaderChildren(
      summarizeUnifiedChildren('p1', parent, [olderDone, newerDone], [], 'asc'),
      true,
    )
    const headerDesc = selectCollabHeaderChildren(
      summarizeUnifiedChildren('p1', parent, [olderDone, newerDone], [], 'desc'),
      true,
    )
    expect(headerAsc.featured && childKey(headerAsc.featured)).toBe('worker:w-old')
    expect(headerAsc.participantProviders).toEqual(['codex', 'gemini'])
    expect(headerDesc.featured && childKey(headerDesc.featured)).toBe('worker:w-new')
    expect(headerDesc.participantProviders).toEqual(['gemini', 'codex'])
  })

  it('assigns stable chronological sequence numbers and formats role-prefixed titles without double prefixes', () => {
    const parent = mkAgent('p1', { provider: 'claude' })
    const w1 = mkAgent('w1', {
      provider: 'codex',
      createdAt: '2026-12-15T10:01:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', label: 'Task: foldAs 缓存优化' },
    })
    const w2 = mkAgent('w2', {
      provider: 'codex',
      createdAt: '2026-12-15T10:02:00.000Z',
      status: 'running',
      lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', label: 'Review · Codex' },
    })
    const w3 = mkAgent('w3', {
      provider: 'claude',
      createdAt: '2026-12-15T10:03:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'side', visibility: 'supervised', label: '/btw README 结构\n说明' },
    })
    const w4 = mkAgent('w4', {
      provider: 'claude',
      createdAt: '2026-12-15T10:04:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', label: '# 同提供商独立任务' },
    })
    const s1 = mkSub('s1', { title: 'Explore auth', status: 'completed' })
    const s2 = mkSub('s2', { title: '@rev', subtitle: 'swarm · Review auth', swarm: true, status: 'completed' })

    const seqMap = indexUnifiedChildren([w3, w1, w4, w2], [s1, s2])
    expect(seqMap.get('worker:w1')).toBe(1)
    expect(seqMap.get('worker:w2')).toBe(2)
    expect(seqMap.get('worker:w3')).toBe(3)
    expect(seqMap.get('worker:w4')).toBe(4)
    expect(seqMap.get('native:s1')).toBe(5)
    expect(seqMap.get('native:s2')).toBe(6)

    const merged = mergeUnifiedChildren('p1', parent, [w3, w1, w4, w2], [s1, s2])
    expect(merged[0].id).toBe('w2')
    expect(merged[0].seq).toBe(2)

    const zh: Record<string, string> = {
      Task: '任务',
      Review: '审查',
      'Side chat': '旁聊',
      Compare: '对比',
      Native: '原生',
      Swarm: 'Swarm',
    }
    const tr = (k: string) => zh[k] ?? k

    const byId = new Map(merged.map((c) => [c.id, c]))
    expect(formatChildDisplayName(childDisplayParts(byId.get('w1')!), tr)).toBe('#1 任务 · foldAs 缓存优化')
    expect(formatChildDisplayName(childDisplayParts(byId.get('w2')!), tr)).toBe('#2 审查 · Codex')
    expect(formatChildDisplayName(childDisplayParts(byId.get('w3')!), tr)).toBe('#3 旁聊 · README 结构 说明')
    expect(formatChildDisplayName(childDisplayParts(byId.get('w4')!), tr)).toBe('#4 任务 · 同提供商独立任务')
    expect(formatChildDisplayName(childDisplayParts(byId.get('s1')!), tr)).toBe('#5 原生 · Explore auth')
    expect(formatChildDisplayName(childDisplayParts(byId.get('s2')!), tr)).toBe('#6 Swarm · @rev')

    expect(childRoleKey(byId.get('w2')!)).toBe('Review')
    expect(childDistinctBadge(byId.get('w2')!, parent.provider)).toBeUndefined()
    expect(childDistinctBadge(byId.get('w3')!, parent.provider)).toBeUndefined()
    expect(childDistinctBadge(byId.get('s1')!, parent.provider)).toBeUndefined()
    expect(childDistinctBadge(byId.get('s2')!, parent.provider)).toBeUndefined()
    expect(childDistinctBadge(byId.get('w4')!, parent.provider)).toBe('Standalone')

    expect(normalizeChildTitle('Review', 'Review')).toBe('Review')
    expect(normalizeChildTitle('Review · ', 'Review')).toBe('Review ·')
  })

  it('evaluates custom user naming templates cleanly with optional tokens, wrappers, and badge restoration', () => {
    const parent = mkAgent('p1', { provider: 'claude' })
    const reviewer = mkAgent('w-rev', {
      provider: 'codex',
      createdAt: '2026-12-15T10:01:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', label: 'Review · Auth flow' },
    })
    const [child] = mergeUnifiedChildren('p1', parent, [reviewer], [])
    const zh = (k: string) => ({ Review: '审查', Task: '任务' })[k] ?? k

    const ctx = childNameContext(child, { providerLabel: 'Codex', modelLabel: 'gpt-5.4' })
    expect(formatChildName(ctx, DEFAULT_SUBTASK_NAME_FORMAT, zh)).toBe('#1 审查 · Auth flow')
    expect(formatChildName(ctx, '{nn} {role} · {title}', zh)).toBe('01 审查 · Auth flow')
    expect(formatChildName(ctx, '#{n} {title}', zh)).toBe('#1 Review · Auth flow')
    expect(formatChildName(ctx, '{nn} {title}', zh)).toBe('01 Review · Auth flow')
    expect(formatChildName(ctx, '[{provider}] {title}', zh)).toBe('[Codex] Review · Auth flow')
    expect(formatChildName(ctx, '[{n}] {provider} ({model}) · {title}', zh)).toBe(
      '[1] Codex (gpt-5.4) · Review · Auth flow',
    )
    expect(formatChildName(ctx, '{title}', zh)).toBe('Review · Auth flow')

    const noSeqNoModel = { ...ctx, seq: undefined, modelLabel: undefined }
    expect(formatChildName(noSeqNoModel, '#{n} {role} · ({model}) · {title}', zh)).toBe('审查 · Auth flow')
    expect(formatChildName({ ...ctx, providerLabel: '' }, '[{provider}] {title}', zh)).toBe('Review · Auth flow')
    expect(formatChildName(ctx, '   ', zh)).toBe('#1 审查 · Auth flow')
    expect(formatChildName(noSeqNoModel, '({model})', zh)).toBe('Review · Auth flow')

    expect(formatChildNameSegments(ctx, '#{n} {role} · {title}', zh)).toEqual([
      { kind: 'index', text: '#1' },
      { kind: 'sep', text: ' ' },
      { kind: 'meta', text: '审查' },
      { kind: 'sep', text: ' · ' },
      { kind: 'title', text: 'Auth flow' },
    ])

    expect(childDistinctBadge(child, parent.provider, '#{n} {role} · {title}')).toBeUndefined()
    expect(childDistinctBadge(child, parent.provider, '#{n} {title}')).toBe('Review')
    expect(childDistinctBadge(child, parent.provider, '{title}')).toBe('Review')

    expect(isSubtaskNameFormat('#{n} {role} · {title}')).toBe(true)
    expect(isSubtaskNameFormat('{title}')).toBe(true)
    expect(isSubtaskNameFormat('custom {model}')).toBe(false)
    expect(normalizeSubtaskNameFormat('custom {model}')).toBe(DEFAULT_SUBTASK_NAME_FORMAT)
  })

  it('projects subagent dock modes across hidden, single, group, fanout, approval, actionable, and settled states', () => {
    const nowMs = Date.parse('2026-12-28T06:00:00.000Z')
    const parent = mkAgent('p1', {
      provider: 'claude',
      lastUserMessageAt: '2026-12-28T05:55:00.000Z',
    })

    expect(projectSubagentDock('p1', parent, [], [], { nowMs }).crownMode).toBe('hidden')

    const single = projectSubagentDock(
      'p1',
      parent,
      [
        mkAgent('w1', {
          provider: 'codex',
          status: 'running',
          updatedAt: '2026-12-28T05:59:30.000Z',
          lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', label: 'Codex Review' },
        }),
      ],
      [],
      { nowMs },
    )
    expect(single.crownMode).toBe('single')
    expect(single.runningCount).toBe(1)

    const waitingParent = mkAgent('p1', { provider: 'claude', status: 'idle', waitingOnWorkers: 2 })
    const waitingDock = projectSubagentDock(
      'p1',
      waitingParent,
      [
        mkAgent('w-wait', {
          provider: 'codex',
          status: 'running',
          pending: [permissionOf({ id: 'perm-1', title: 'Run shell', kind: 'shell' })!],
          lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', label: 'Codex Audit' },
        }),
        mkAgent('w-run', {
          provider: 'gemini',
          status: 'running',
          lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', label: 'Tests' },
        }),
      ],
      [],
      { nowMs },
    )
    expect(waitingDock.crownMode).toBe('group')
    expect(waitingDock.waitingOnWorkers).toBe(true)
    expect(waitingDock.waitingCount).toBe(1)
    expect(waitingDock.waitingChild?.id).toBe('w-wait')

    const fanoutWorkers = [1, 2, 3, 4, 5, 6].map((n) =>
      mkAgent(`f${n}`, {
        provider: 'codex',
        status: n <= 2 ? 'idle' : 'running',
        createdAt: `2026-12-28T05:56:0${n}.000Z`,
        updatedAt: `2026-12-28T05:58:0${n}.000Z`,
        lineage: {
          parentAgentId: 'p1',
          role: 'worker',
          visibility: 'supervised',
          wakeGroupId: 'scan-wave',
          label: `Scan ${n}`,
        },
      }),
    )
    const oldWorker = mkAgent('old-1', {
      provider: 'claude',
      status: 'idle',
      createdAt: '2026-12-28T04:00:00.000Z',
      updatedAt: '2026-12-28T04:05:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', label: 'Old scan' },
    })
    const fanout = projectSubagentDock('p1', parent, [...fanoutWorkers, oldWorker], [], { nowMs })
    expect(fanout.crownMode).toBe('fanout')
    expect(fanout.totalActiveCount).toBe(6)
    expect(fanout.doneInActiveCount).toBe(2)
    expect(fanout.runningCount).toBe(4)
    expect(fanout.completedCount).toBe(1)
    expect(fanout.completedGroups.map((g) => g.bucket)).toEqual(['earlier'])

    const finishedWorktree = projectSubagentDock(
      'p1',
      parent,
      [
        mkAgent('wt1', {
          provider: 'claude',
          status: 'idle',
          lineage: {
            parentAgentId: 'p1',
            role: 'worker',
            visibility: 'supervised',
            isolation: 'worktree',
            managedBy: 'user',
            diffStat: { additions: 42, deletions: 11, files: ['a.ts'] },
          },
        }),
        mkAgent('wt2', {
          provider: 'codex',
          status: 'idle',
          lineage: {
            parentAgentId: 'p1',
            role: 'worker',
            visibility: 'supervised',
            isolation: 'worktree',
            managedBy: 'user',
            diffStat: { additions: 29, deletions: 8, files: ['b.ts'] },
          },
        }),
      ],
      [],
      { nowMs },
    )
    expect(finishedWorktree.crownMode).toBe('settled')
    expect(finishedWorktree.totalActiveCount).toBe(0)
    expect(finishedWorktree.completedCount).toBe(2)

    const settled = projectSubagentDock(
      'p1',
      parent,
      [
        mkAgent('recent-done', {
          provider: 'codex',
          status: 'idle',
          updatedAt: '2026-12-28T05:56:00.000Z',
          lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', label: 'Recent' },
        }),
        oldWorker,
      ],
      [],
      { nowMs },
    )
    expect(settled.crownMode).toBe('settled')
    expect(settled.completedCount).toBe(2)
    expect(settled.completedGroups.map((g) => g.bucket)).toEqual(['recent', 'earlier'])
  })
})
