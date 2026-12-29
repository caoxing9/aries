import { describe, expect, it } from 'vitest'
import type { Subagent } from './conversation'
import { foldAs, summarize, workTally } from './fold'
import { type Agent, type Provider, agentOf, permissionOf } from './model'
import { extractOrchestrationToolWorkers, orchestrationToolActions } from './orchTool'
import { isChildRunning, isChildWaiting } from './subagents'
import { type Item, itemOf, parseOrchestrationDelivery } from './timeline'
import {
  childLifecycle,
  collectTurnSubagentEvidence,
  extractLastTurnEvidence,
  isDockedSubagentToolItem,
  isOrchEvidenceTool,
  isOrchToolCall,
  isOrchToolFailed,
  projectConversationSubagents,
  projectSettledTurnSubagents,
  sameTurnSubagentEvidence,
} from './turnSubagents'

const providers: Provider[] = [
  { id: 'antigravity', label: 'Antigravity', status: 'ready', enabled: true, models: [], modes: [] },
  { id: 'codex', label: 'Codex', status: 'ready', enabled: true, models: [], modes: [] },
  { id: 'parker', label: 'Parker', status: 'ready', enabled: true, models: [], modes: [] },
  { id: 'claude', label: 'Claude', status: 'ready', enabled: true, models: [], modes: [] },
]

function mkAgent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    ...agentOf({ id, provider: 'antigravity', title: id, cwd: '/repo' })!,
    workspaceId: 'ws-1',
    createdAt: '2026-12-28T08:00:00.000Z',
    updatedAt: '2026-12-28T08:00:00.000Z',
    ...overrides,
  }
}

function mkSub(id: string, overrides: Partial<Subagent> = {}): Subagent {
  return { id, parentId: 'p1', title: id, subtitle: '', status: 'completed', ...overrides }
}

function mkTool(
  callId: string,
  name: string,
  detailType: string,
  status: string,
  summary: string,
  detail: Record<string, unknown>,
): Extract<Item, { kind: 'tool' }> {
  return { kind: 'tool', callId, name, detailType, status, summary, detail: { type: detailType, ...detail } }
}

describe('turnSubagents unified model', () => {
  it('merges mixed sync wait + Rust-enriched orchWorkers + async delivery + native subagents into one settled row', () => {
    const w1 = mkAgent('w1', {
      provider: 'parker',
      model: 'gemini-4-neon',
      createdAt: '2026-12-28T08:01:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', label: 'gemini-ssot-r1' },
    })
    const w2 = mkAgent('w2', {
      provider: 'codex',
      model: 'gpt-6.3-astra',
      createdAt: '2026-12-28T08:02:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', label: 'codex-ssot-r1' },
    })
    const w3 = mkAgent('w3', {
      provider: 'parker',
      model: 'gemini-4-neon',
      createdAt: '2026-12-28T08:05:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', label: 'gemini-ssot-verify' },
    })
    const w4 = mkAgent('w4', {
      provider: 'codex',
      model: 'gpt-6.3-astra',
      createdAt: '2026-12-28T08:06:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', label: 'codex-ergic-ssot-verify' },
    })
    const sub1 = mkSub('call-sub-1', { title: 'Ergic SSOT Reviewer', subtitle: 'research', status: 'completed' })

    const items: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'Run 2 rounds x 3 reviewers', at: '2026-12-28T08:00:00.000Z' },
      mkTool('c-w1', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'wait', workerIds: ['w1', 'w2'] },
        orch: {
          actions: ['wait'],
          primaryAction: 'wait',
          docked: true,
          isEvidence: true,
          isSettle: false,
          isError: false,
          peer: false,
          workersCount: 2,
        },
        orchActions: ['wait'],
        orchWorkers: [
          {
            workerId: 'w1',
            label: 'gemini-ssot-r1',
            provider: 'parker',
            phase: 'completed',
            hasOutcome: true,
            sourceAction: 'wait',
          },
          {
            workerId: 'w2',
            label: 'codex-ssot-r1',
            provider: 'codex',
            phase: 'failed',
            error: 'rate limit',
            hasOutcome: true,
            sourceAction: 'wait',
          },
        ],
      }),
      mkTool('c-w2', 'Bash', 'shell', 'completed', 'aries worker wait w3', {
        command: 'aries worker wait w3',
        orch: {
          actions: ['wait'],
          primaryAction: 'wait',
          docked: true,
          isEvidence: true,
          isSettle: false,
          isError: false,
          peer: false,
          workerId: 'w3',
          provider: 'parker',
          label: 'gemini-ssot-verify',
          workersCount: 1,
        },
        orchActions: ['wait'],
        orchWorkers: [
          {
            workerId: 'w3',
            label: 'gemini-ssot-verify',
            provider: 'parker',
            phase: 'completed',
            hasOutcome: true,
            sourceAction: 'wait',
          },
        ],
        output: '{"completed":[{"workerId":"w3",...\n…\n...truncated',
        outputCut: 9000,
      }),
      mkTool('call-sub-1', 'Subagent', 'sub_agent', 'completed', 'Ergic SSOT Reviewer', {
        subAgentType: 'research',
        description: 'Ergic SSOT Reviewer',
      }),
      {
        kind: 'user',
        messageId: 'u-del-4',
        source: 'orchestration',
        text: 'Worker result: codex-ergic-ssot-verify (codex, completed)',
        orchestration: {
          workers: [
            {
              workerId: 'w4',
              label: 'codex-ergic-ssot-verify',
              provider: 'codex',
              role: 'reviewer',
              status: 'completed',
            },
          ],
        },
      },
      { kind: 'assistant', text: 'All 2 rounds x 3 reviewers approved.', at: '2026-12-28T08:15:00.000Z' },
    ]

    const folded = foldAs(items, false, {}, 'quiet', { dockedSubagents: true })
    expect(folded.filter((r) => r.kind === 'subagents')).toHaveLength(1)
    expect(folded.some((r) => r.kind === 'orch')).toBe(false)

    const entries = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items,
      start: 1,
      end: items.length,
      workers: [w1, w2, w3, w4],
      subagents: [sub1],
      providers,
    })
    expect(entries.map((e) => e.key)).toEqual(['worker:w1', 'worker:w2', 'worker:w3', 'worker:w4', 'native:call-sub-1'])
    expect(entries.find((e) => e.key === 'worker:w2')?.status).toBe('failed')
    expect(entries.find((e) => e.key === 'worker:w2')?.detail).toBe('rate limit')
    expect(entries.find((e) => e.key === 'native:call-sub-1')?.nameCtx.roleKey).toBe('Native')
    expect(entries.find((e) => e.key === 'native:call-sub-1')?.detail).toBe('research')
  })

  it('projects crownMode and phase across hidden, single, group, fanout, approval, detached native, synthesizing, and settled', () => {
    const parent = mkAgent('p1', { status: 'idle', lastUserMessageAt: '2026-12-28T08:00:00.000Z' })
    const emptyEv = extractLastTurnEvidence([])
    expect(projectConversationSubagents('p1', parent, [], [], emptyEv, { running: false }).dock.crownMode).toBe(
      'hidden',
    )

    const wSingle = mkAgent('w-single', {
      provider: 'codex',
      status: 'running',
      updatedAt: '2026-12-28T08:01:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', label: 'Codex Review' },
    })
    const singlePlan = projectConversationSubagents('p1', parent, [wSingle], [], emptyEv, { running: false })
    expect(singlePlan.dock.crownMode).toBe('single')
    expect(singlePlan.phase).toBe('active')

    const waitingParent = mkAgent('p1', {
      status: 'idle',
      waitingOnWorkers: 2,
      lastUserMessageAt: '2026-12-28T08:00:00.000Z',
    })
    const wWait = mkAgent('w-wait', {
      provider: 'codex',
      status: 'running',
      pending: [permissionOf({ id: 'perm-1', title: 'Run shell', kind: 'shell' })!],
      lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', label: 'Audit' },
    })
    const waitPlan = projectConversationSubagents('p1', waitingParent, [wWait, wSingle], [], emptyEv, {
      running: false,
    })
    expect(waitPlan.dock.crownMode).toBe('group')
    expect(waitPlan.dock.waitingCount).toBe(1)
    expect(waitPlan.dock.waitingChild?.id).toBe('w-wait')

    const fanoutWorkers = [1, 2, 3, 4, 5, 6].map((n) =>
      mkAgent(`f${n}`, {
        provider: 'codex',
        status: n <= 2 ? 'idle' : 'running',
        updatedAt: `2026-12-28T08:01:0${n}.000Z`,
        lineage: {
          parentAgentId: 'p1',
          role: 'worker',
          visibility: 'supervised',
          wakeGroupId: 'scan',
          label: `Scan ${n}`,
        },
      }),
    )
    const oldWorker = mkAgent('old-1', {
      provider: 'claude',
      status: 'idle',
      updatedAt: '2026-12-28T07:00:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', label: 'Old' },
    })
    const fanoutPlan = projectConversationSubagents('p1', parent, [...fanoutWorkers, oldWorker], [], emptyEv, {
      running: false,
    })
    expect(fanoutPlan.dock.crownMode).toBe('fanout')
    expect(fanoutPlan.dock.totalActiveCount).toBe(6)
    expect(fanoutPlan.dock.completedCount).toBe(1)

    const subDone = mkSub('call-s1', { title: 'Scan A', subtitle: 'research', status: 'completed' })
    const subRun = mkSub('call-s2', { title: 'Scan B', subtitle: 'research', status: 'running' })
    const detachedItems: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'scan both', at: '2026-12-28T08:00:00.000Z' },
      mkTool('call-s1', 'Subagent', 'sub_agent', 'completed', 'Scan A', {
        subAgentType: 'research',
        description: 'Scan A',
      }),
      mkTool('call-s2', 'Subagent', 'sub_agent', 'completed', 'Scan B', {
        subAgentType: 'research',
        description: 'Scan B',
      }),
      { kind: 'assistant', text: 'Launched both.', at: '2026-12-28T08:00:05.000Z' },
    ]
    const ev = extractLastTurnEvidence(detachedItems)
    const livePlan = projectConversationSubagents('p1', parent, [], [subDone, subRun], ev, { running: false })
    expect(livePlan.phase).toBe('active')
    expect(livePlan.suppressLastTurnSettled).toBe(true)
    expect(livePlan.dock.active.map((c) => c.id)).toEqual(['call-s2', 'call-s1'])
    expect(
      foldAs(detachedItems, false, {}, 'quiet', {
        dockedSubagents: true,
        liveSubagents: livePlan.suppressLastTurnSettled,
      }).some((r) => r.kind === 'subagents'),
    ).toBe(false)

    const subRunFinished = { ...subRun, status: 'completed' }
    const synthPlan = projectConversationSubagents(
      'p1',
      mkAgent('p1', { status: 'running' }),
      [],
      [subDone, subRunFinished],
      ev,
      { running: true },
    )
    expect(synthPlan.phase).toBe('synthesizing')
    expect(synthPlan.suppressLastTurnSettled).toBe(true)
    expect(synthPlan.dock.doneInActiveCount).toBe(2)

    const settledPlan = projectConversationSubagents('p1', parent, [], [subDone, subRunFinished], ev, {
      running: false,
    })
    expect(settledPlan.phase).toBe('settled')
    expect(settledPlan.suppressLastTurnSettled).toBe(false)
    expect(
      foldAs(detachedItems, false, {}, 'quiet', {
        dockedSubagents: true,
        liveSubagents: settledPlan.suppressLastTurnSettled,
      }).filter((r) => r.kind === 'subagents'),
    ).toHaveLength(1)
  })

  it('prevents overlapping-turn running children and fallback-wave siblings from duplicating or rendering as Finished', () => {
    const parent = mkAgent('p1', { status: 'running', lastUserMessageAt: '2026-12-28T08:10:00.000Z' })
    const wRun = mkAgent('w-run', {
      provider: 'codex',
      status: 'running',
      updatedAt: '2026-12-28T08:10:05.000Z',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        label: 'Long Build',
        wakeGroupId: 'g1',
      },
    })
    const wDoneInTurnB = mkAgent('w-done', {
      provider: 'claude',
      status: 'idle',
      updatedAt: '2026-12-28T08:10:02.000Z',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        label: 'Fast Lint',
        wakeGroupId: 'g1',
        outcome: 'completed',
      },
    })
    const wOldDone = mkAgent('w-old', {
      provider: 'claude',
      status: 'idle',
      updatedAt: '2026-12-28T08:02:00.000Z',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        label: 'Old Lint',
        wakeGroupId: 'g1',
        outcome: 'completed',
      },
    })
    const subRun = mkSub('sub-run', { title: 'Background Scan', status: 'running' })
    const subDone = mkSub('sub-done', { title: 'Done Scan', status: 'completed' })

    const items: Item[] = [
      { kind: 'user', messageId: 'uA', text: 'Turn A', at: '2026-12-28T08:00:00.000Z' },
      mkTool('c-d1', 'aries_orch', 'unknown', 'completed', '', {
        orch: {
          actions: ['delegate'],
          primaryAction: 'delegate',
          docked: true,
          isEvidence: true,
          isSettle: false,
          isError: false,
          peer: false,
          workerId: 'w-run',
          provider: 'codex',
          label: 'Long Build',
          workersCount: 1,
        },
        orchActions: ['delegate'],
        orchWorkers: [
          { workerId: 'w-run', provider: 'codex', label: 'Long Build', sourceAction: 'delegate', hasOutcome: false },
        ],
      }),
      mkTool('c-d2', 'aries_orch', 'unknown', 'completed', '', {
        orch: {
          actions: ['delegate'],
          primaryAction: 'delegate',
          docked: true,
          isEvidence: true,
          isSettle: false,
          isError: false,
          peer: false,
          workerId: 'w-done',
          provider: 'claude',
          label: 'Fast Lint',
          workersCount: 1,
        },
        orchActions: ['delegate'],
        orchWorkers: [
          { workerId: 'w-done', provider: 'claude', label: 'Fast Lint', sourceAction: 'delegate', hasOutcome: false },
        ],
      }),
      mkTool('sub-run', 'Subagent', 'sub_agent', 'completed', 'Background Scan', { description: 'Background Scan' }),
      mkTool('sub-done', 'Subagent', 'sub_agent', 'completed', 'Done Scan', { description: 'Done Scan' }),
      { kind: 'assistant', text: 'Launched', at: '2026-12-28T08:00:05.000Z' },
      { kind: 'user', messageId: 'uB', text: 'Turn B check', at: '2026-12-28T08:10:00.000Z' },
      mkTool('c-sB', 'aries_orch', 'unknown', 'completed', '', {
        orch: {
          actions: ['send'],
          primaryAction: 'send',
          docked: true,
          isEvidence: true,
          isSettle: false,
          isError: false,
          peer: false,
          workerId: 'w-run',
          workersCount: 1,
        },
        orchActions: ['send'],
        orchWorkers: [{ workerId: 'w-run', sourceAction: 'send', hasOutcome: false }],
      }),
      mkTool('sub-run-b', 'agent', 'sub_agent', 'completed', 'Background Scan', {
        description: 'Background Scan',
        subagentIds: ['sub-run'],
      }),
    ]

    const planB = projectConversationSubagents(
      'p1',
      parent,
      [wRun, wDoneInTurnB],
      [subRun, subDone],
      extractLastTurnEvidence(items),
      { running: true },
    )
    const turnA = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items,
      start: 1,
      end: 6,
      workers: [wRun, wDoneInTurnB],
      subagents: [subRun, subDone],
      providers,
      activeChildKeys: planB.activeChildKeys,
      liveDockChildKeys: planB.liveDockChildKeys,
      lastTurnChildKeys: planB.lastTurnChildKeys,
      isLastTurn: false,
    })
    expect(turnA.some((e) => e.key === 'worker:w-run')).toBe(false)
    expect(turnA.some((e) => e.key === 'native:sub-run')).toBe(false)
    expect(turnA.some((e) => e.key === 'native:sub-done')).toBe(true)

    const itemsNoBEvidence = items.slice(0, 7)
    const planFallback = projectConversationSubagents(
      'p1',
      parent,
      [wRun, wDoneInTurnB, wOldDone],
      [subRun],
      extractLastTurnEvidence(itemsNoBEvidence),
      {
        running: true,
        humanTurnStartAt: '2026-12-28T08:10:00.000Z',
      },
    )
    expect(planFallback.liveDockChildKeys.has('worker:w-done')).toBe(true)
    expect(planFallback.liveDockChildKeys.has('worker:w-old')).toBe(false)
    const turnAWithFallback = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items: itemsNoBEvidence,
      start: 1,
      end: 6,
      workers: [wRun, wDoneInTurnB],
      subagents: [subRun, subDone],
      providers,
      activeChildKeys: planFallback.activeChildKeys,
      liveDockChildKeys: planFallback.liveDockChildKeys,
      lastTurnChildKeys: planFallback.lastTurnChildKeys,
      isLastTurn: false,
    })
    expect(turnAWithFallback.map((e) => e.key)).toEqual(['native:sub-done'])
  })

  it('isolates historical snapshots across multi-turn worker reuse and ignores peer sends', () => {
    const wReuse = mkAgent('w1', {
      provider: 'codex',
      status: 'error',
      lastFailure: { reason: 'tool_failed', detail: 'Turn B crash', retryable: false },
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        label: 'Fixer',
        outcome: 'failed',
        diffStat: { additions: 99, deletions: 44, files: ['turn-b.ts'] },
      },
    })
    const items: Item[] = [
      { kind: 'user', messageId: 'uA', text: 'Turn A', at: '2026-12-28T08:00:00.000Z' },
      mkTool('c-peer', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'send', workerId: 'peer-99', prompt: 'hi' },
        orch: {
          actions: ['send'],
          primaryAction: 'send',
          docked: false,
          isEvidence: false,
          isSettle: false,
          isError: false,
          peer: true,
        },
        orchActions: ['send'],
        peer: true,
      }),
      mkTool('c-A', 'aries_orch', 'unknown', 'completed', '', {
        orch: {
          actions: ['wait'],
          primaryAction: 'wait',
          docked: true,
          isEvidence: true,
          isSettle: false,
          isError: false,
          peer: false,
          workerId: 'w1',
          provider: 'codex',
          label: 'Fixer',
          workersCount: 1,
        },
        orchActions: ['wait'],
        orchWorkers: [
          {
            workerId: 'w1',
            label: 'Fixer',
            provider: 'codex',
            phase: 'completed',
            hasOutcome: true,
            sourceAction: 'wait',
          },
        ],
      }),
      { kind: 'assistant', text: 'A done', at: '2026-12-28T08:01:00.000Z' },
      { kind: 'user', messageId: 'uB', text: 'Turn B', at: '2026-12-28T08:05:00.000Z' },
      mkTool('c-B', 'aries_orch', 'unknown', 'completed', '', {
        orch: {
          actions: ['send'],
          primaryAction: 'send',
          docked: true,
          isEvidence: true,
          isSettle: false,
          isError: false,
          peer: false,
          workerId: 'w1',
          workersCount: 1,
        },
        orchActions: ['send'],
        orchWorkers: [{ workerId: 'w1', sourceAction: 'send', hasOutcome: false }],
      }),
      { kind: 'assistant', text: 'B done', at: '2026-12-28T08:06:00.000Z' },
      { kind: 'user', messageId: 'uC', text: 'Turn C', at: '2026-12-28T08:10:00.000Z' },
      { kind: 'assistant', text: 'C done', at: '2026-12-28T08:11:00.000Z' },
    ]
    expect(isOrchToolCall(items[1])).toBe(false)
    expect(isOrchEvidenceTool(items[1])).toBe(false)
    expect(isDockedSubagentToolItem(items[1])).toBe(false)

    const turnAFromC = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items,
      start: 1,
      end: 4,
      workers: [wReuse],
      subagents: [],
      providers,
      lastTurnChildKeys: new Set(),
      isLastTurn: false,
    })
    expect(turnAFromC).toHaveLength(1)
    expect(turnAFromC[0].status).toBe('completed')
    expect(turnAFromC[0].additions).toBeUndefined()
    expect(turnAFromC[0].deletions).toBeUndefined()
    expect(turnAFromC[0].detail).toBeUndefined()
  })

  it('resolves Swarm, Codex repeated/partial/unloaded explicit subagentIds, and bijective legacy empty-ID deliveries', () => {
    const subSw1 = mkSub('call-sw:fix-1', { title: '@fix-1', subtitle: 'swarm · Fix parser', swarm: true })
    const subSw2 = mkSub('swarm:cid-2', { title: '@fix-2', subtitle: 'swarm · Fix router', swarm: true })
    const subCx1 = mkSub('thread-1', { title: 'Audit auth', status: 'completed' })
    const otherSameTitle = mkSub('thread-other', { title: 'Audit auth', status: 'completed' })

    const items: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'run' },
      mkTool('call-sw', 'Swarm', 'sub_agent', 'completed', '@fix-1, @fix-2 — Repair tests', {
        subAgentType: 'swarm',
        description: '@fix-1, @fix-2 — Repair tests',
      }),
      mkTool('c-spawn', 'agent', 'sub_agent', 'completed', 'Audit auth', {
        description: 'Audit auth',
        subagentIds: ['thread-1'],
      }),
      mkTool('c-wait', 'agent', 'sub_agent', 'completed', 'Wait auth', {
        description: 'Wait auth',
        subagentIds: ['thread-1'],
      }),
      mkTool('c-part', 'agent', 'sub_agent', 'completed', 'Batch', {
        description: 'Batch',
        subagentIds: ['thread-1', 'thread-missing'],
      }),
      mkTool('c-part-2', 'agent', 'sub_agent', 'completed', 'Batch', {
        description: 'Batch',
        subagentIds: ['thread-missing'],
      }),
    ]
    const entries = projectSettledTurnSubagents({
      parentProvider: 'codex',
      items,
      start: 1,
      end: items.length,
      workers: [],
      subagents: [subSw1, subSw2, subCx1, otherSameTitle],
      providers,
    })
    expect(entries.map((e) => e.key)).toEqual([
      'native:call-sw:fix-1',
      'native:swarm:cid-2',
      'native:thread-1',
      'native-fallback:thread-missing',
    ])
    expect(entries[0].nameCtx.roleKey).toBe('Swarm')
    expect(entries[3].clickable).toBe(false)

    const survivingReview = mkAgent('w-surviving', {
      provider: 'codex',
      status: 'idle',
      lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', label: 'Review' },
    })
    const coalescedItems: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'run' },
      {
        kind: 'user',
        messageId: 'u-coal',
        source: 'orchestration',
        text: 'Coalesced results from 2 workers\n- Review (codex) · failed\n- Review (codex) · completed',
        orchestration: {
          workers: [
            { workerId: '', label: 'Review', provider: 'codex', status: 'failed' },
            { workerId: '', label: 'Review', provider: 'codex', status: 'completed' },
          ],
        },
      },
    ]
    const coalesced = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items: coalescedItems,
      start: 1,
      end: 2,
      workers: [survivingReview],
      subagents: [],
      providers,
    })
    expect(coalesced.map((e) => e.status)).toEqual(['failed', 'completed'])
  })

  it('consumes Rust-enriched orchWorkers/orchActions/outputIsError cleanly, sorts transitively, and stabilizes waveKey', () => {
    const recovery = itemOf({
      type: 'user_message',
      source: 'orchestration',
      text: 'Policy denied command.',
      orchestration: { kind: 'execution_recovery', reason: 'policy_denied', attempt: 1 },
    })
    expect(recovery?.kind === 'user' && parseOrchestrationDelivery(recovery)).toEqual([])

    const truncatedErr = mkTool('c-err', 'aries_orch', 'unknown', 'completed', '', {
      input: { action: 'wait', workerIds: ['w1'] },
      orch: {
        actions: ['wait'],
        primaryAction: 'wait',
        docked: false,
        isEvidence: false,
        isSettle: false,
        isError: true,
        peer: false,
      },
      orchActions: ['wait'],
      output: '{"content":[{"type":"text","text":"big error...\n…\n...tail',
      outputCut: 4200,
      outputIsError: true,
    })
    expect(isOrchToolFailed(truncatedErr)).toBe(true)
    expect(isDockedSubagentToolItem(truncatedErr)).toBe(false)
    expect(extractOrchestrationToolWorkers(truncatedErr)).toEqual([])
    expect(summarize([truncatedErr]).failed).toBe(1)

    const nonOrchMcpErr = mkTool('c-mcp-err', 'memory_save', 'unknown', 'completed', '', {
      outputIsError: true,
    })
    expect(isOrchToolFailed(nonOrchMcpErr)).toBe(true)
    expect(summarize([nonOrchMcpErr]).failed).toBe(1)

    const subagentsQuiet = mkTool('c-sub-list', 'Bash', 'shell', 'completed', 'aries subagent list', {
      command: 'aries subagent list',
      orch: {
        actions: ['subagents_list'],
        primaryAction: 'subagents_list',
        docked: false,
        isEvidence: false,
        isSettle: false,
        isError: false,
        peer: false,
      },
    })
    expect(isOrchToolCall(subagentsQuiet)).toBe(false)
    expect(isOrchEvidenceTool(subagentsQuiet)).toBe(false)
    expect(isDockedSubagentToolItem(subagentsQuiet)).toBe(false)

    const normalShell = mkTool('c-cat', 'Bash', 'shell', 'completed', 'cat fixture.json', {
      command: 'cat fixture.json',
      output: '{"isError":true}',
    })
    expect(isOrchToolFailed(normalShell)).toBe(false)
    expect(summarize([normalShell]).failed).toBe(0)

    const enrichedShell = mkTool('c-sr', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker send peer-1 "hi" && aries worker read w-arch',
      orch: {
        actions: ['send', 'read'],
        primaryAction: 'send',
        docked: false,
        isEvidence: true,
        isSettle: false,
        isError: false,
        peer: false,
        workersCount: 2,
      },
      orchActions: ['send', 'read'],
      orchWorkers: [
        { workerId: 'peer-1', sourceAction: 'send', hasOutcome: false },
        { workerId: 'w-arch', provider: 'codex', status: 'completed', sourceAction: 'read', hasOutcome: true },
      ],
    })
    expect(orchestrationToolActions(enrichedShell)).toEqual(['send', 'read'])
    expect(
      projectSettledTurnSubagents({
        parentProvider: 'antigravity',
        items: [{ kind: 'user', messageId: 'u1', text: 'go' }, enrichedShell],
        start: 1,
        end: 2,
        workers: [],
        subagents: [],
        providers,
      }).map((e) => [e.key, e.status]),
    ).toEqual([['worker:w-arch', 'completed']])

    const buckets = mkTool('c-buckets', 'aries_orch', 'unknown', 'completed', '', {
      orch: {
        actions: ['wait'],
        primaryAction: 'wait',
        docked: true,
        isEvidence: true,
        isSettle: false,
        isError: false,
        peer: false,
        workersCount: 3,
      },
      orchActions: ['wait'],
      orchWorkers: [
        { workerId: 'w-done', phase: 'completed', status: 'idle', hasOutcome: true, sourceAction: 'wait' },
        { workerId: 'w-wh', phase: 'waiting_human', status: 'waiting', hasOutcome: false, sourceAction: 'wait' },
        { workerId: 'w-sr', phase: 'running', status: 'running', hasOutcome: false, sourceAction: 'wait' },
      ],
    })
    expect(extractOrchestrationToolWorkers(buckets).map((w) => [w.workerId, w.status, w.hasOutcome])).toEqual([
      ['w-done', 'completed', true],
      ['w-wh', 'waiting', false],
      ['w-sr', 'running', false],
    ])

    const wA = mkAgent('wA', {
      provider: 'codex',
      createdAt: '2026-12-28T08:01:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', label: 'A' },
    })
    const wC = mkAgent('wC', {
      provider: 'codex',
      createdAt: '2026-12-28T08:02:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', label: 'C' },
    })
    const mixedItems: Item[] = [
      { kind: 'user', messageId: 'u-mix', text: 'mix' },
      mkTool('c-1', 'aries_orch', 'unknown', 'completed', '', {
        orch: {
          actions: ['wait'],
          primaryAction: 'wait',
          docked: true,
          isEvidence: true,
          isSettle: false,
          isError: false,
          peer: false,
          workerId: 'wC',
          provider: 'codex',
          label: 'C',
          workersCount: 1,
        },
        orchActions: ['wait'],
        orchWorkers: [{ workerId: 'wC', label: 'C', provider: 'codex', phase: 'completed', hasOutcome: true }],
      }),
      mkTool('c-2', 'Subagent', 'sub_agent', 'completed', 'Unresolved B', { description: 'Unresolved B' }),
      mkTool('c-3', 'aries_orch', 'unknown', 'completed', '', {
        orch: {
          actions: ['wait'],
          primaryAction: 'wait',
          docked: true,
          isEvidence: true,
          isSettle: false,
          isError: false,
          peer: false,
          workerId: 'wA',
          provider: 'codex',
          label: 'A',
          workersCount: 1,
        },
        orchActions: ['wait'],
        orchWorkers: [{ workerId: 'wA', label: 'A', provider: 'codex', phase: 'completed', hasOutcome: true }],
      }),
    ]
    expect(
      projectSettledTurnSubagents({
        parentProvider: 'antigravity',
        items: mixedItems,
        start: 1,
        end: mixedItems.length,
        workers: [wA, wC],
        subagents: [],
        providers,
        sortOrder: 'asc',
      }).map((e) => e.key),
    ).toEqual(['worker:wA', 'worker:wC', 'native-fallback:c-2'])
    expect(
      projectSettledTurnSubagents({
        parentProvider: 'antigravity',
        items: mixedItems,
        start: 1,
        end: mixedItems.length,
        workers: [wA, wC],
        subagents: [],
        providers,
        sortOrder: 'desc',
      }).map((e) => e.key),
    ).toEqual(['worker:wC', 'worker:wA', 'native-fallback:c-2'])

    const parent = mkAgent('p1', { status: 'running' })
    const tailTurn: Item[] = [
      { kind: 'user', messageId: 'u-tail', text: 'tail' },
      mkTool('c-t', 'Subagent', 'sub_agent', 'running', 'Scan', { description: 'Scan' }),
      { kind: 'assistant', text: 'Part 1' },
    ]
    expect(
      sameTurnSubagentEvidence(
        extractLastTurnEvidence(tailTurn),
        extractLastTurnEvidence([...tailTurn.slice(0, 2), { kind: 'assistant', text: 'Part 1 + Part 2' }]),
      ),
    ).toBe(true)
    const prepended: Item[] = [
      { kind: 'user', messageId: 'u-old', text: 'old' },
      { kind: 'assistant', text: 'old' },
      ...tailTurn,
    ]
    expect(
      projectConversationSubagents('p1', parent, [], [], extractLastTurnEvidence(prepended), { running: true }).waveKey,
    ).toBe(
      projectConversationSubagents('p1', parent, [], [], extractLastTurnEvidence(tailTurn), { running: true }).waveKey,
    )
    expect(
      collectTurnSubagentEvidence(
        [mkTool('c-0', 'Subagent', 'sub_agent', 'completed', 'Orphan', { description: 'Orphan' })],
        0,
        0,
        1,
      ).nativeToolIndices,
    ).toEqual([0])
  })

  it('keeps turnEnd on top-placed duration, excludes docked tools from workTally, and distinguishes waiting-on-subworkers from waiting-approval', () => {
    const items: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'apply', at: '2026-12-28T08:00:00.000Z' },
      { kind: 'reasoning', text: 'Thinking' },
      mkTool('c-d', 'aries_orch', 'unknown', 'completed', '', {
        orch: {
          actions: ['delegate'],
          primaryAction: 'delegate',
          docked: true,
          isEvidence: true,
          isSettle: false,
          isError: false,
          peer: false,
          workerId: 'w1',
          provider: 'codex',
          workersCount: 1,
        },
        orchActions: ['delegate'],
        orchWorkers: [{ workerId: 'w1', provider: 'codex', sourceAction: 'delegate', hasOutcome: false }],
      }),
      { kind: 'assistant', text: 'Applied.', at: '2026-12-28T08:01:00.000Z' },
      mkTool('c-apply', 'Bash', 'shell', 'completed', 'aries worker apply w1', {
        command: 'aries worker apply w1',
        orch: {
          actions: ['apply'],
          primaryAction: 'apply',
          docked: false,
          isEvidence: true,
          isSettle: true,
          isError: false,
          peer: false,
          workerId: 'w1',
          workersCount: 1,
        },
        orchActions: ['apply'],
        orchWorkers: [{ workerId: 'w1', sourceAction: 'apply', hasOutcome: false }],
      }),
    ]
    const folded = foldAs(items, false, {}, 'quiet', { dockedSubagents: true, turnDuration: 'top-left' })
    const replyRow = folded.find((r) => r.kind === 'item' && r.index === 3)
    expect(replyRow?.kind === 'item' && replyRow.turnEnd).toBe(true)
    expect(workTally(items, 1, 3, true)[0].calls).toBe(0)

    const waitingOnSubworkers = mkAgent('w-mid', {
      status: 'idle',
      pending: [],
      execution: { phase: 'waiting' },
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised' },
    })
    const child = {
      kind: 'worker' as const,
      id: 'w-mid',
      parentId: 'p1',
      provider: 'codex',
      worker: waitingOnSubworkers,
    }
    expect(isChildWaiting(child)).toBe(false)
    expect(isChildRunning(child)).toBe(true)
    expect(childLifecycle(child)).toBe('running')
  })

  it('keeps completed MCP isError delegate calls surfaced inline as orchestration tools instead of docked or folded', () => {
    const failedMcp = mkTool('c-mcp-err', 'mcp__aries_orch__aries_orch', 'unknown', 'completed', '', {
      outputIsError: true,
      orch: {
        actions: ['delegate'],
        primaryAction: 'delegate',
        docked: true,
        isEvidence: true,
        isSettle: false,
        isError: true,
        peer: false,
        provider: 'codex',
        label: 'Auth audit',
      },
      orchActions: ['delegate'],
    })
    expect(isOrchToolCall(failedMcp)).toBe(true)
    expect(isOrchToolFailed(failedMcp)).toBe(true)
    expect(isDockedSubagentToolItem(failedMcp)).toBe(false)
    expect(extractOrchestrationToolWorkers(failedMcp)).toEqual([])

    const items: Item[] = [
      { kind: 'user', messageId: 'u-err', text: 'delegate' },
      failedMcp,
      { kind: 'assistant', text: 'Delegation failed.', at: '2026-12-28T08:01:00.000Z' },
    ]
    const folded = foldAs(items, false, {}, 'quiet', { dockedSubagents: true })
    expect(folded.some((row) => row.kind === 'item' && row.index === 1)).toBe(true)
  })
})
