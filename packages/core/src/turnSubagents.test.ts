import { describe, expect, it } from 'vitest'
import type { Subagent } from './conversation'
import { foldAs, summarize, workTally } from './fold'
import { type Agent, type Provider, agentOf } from './model'
import { extractOrchestrationToolWorkers, shellOrchestrationAction, shellOrchestrationActions } from './orchTool'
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
  return {
    id,
    parentId: 'p1',
    title: id,
    subtitle: '',
    status: 'completed',
    ...overrides,
  }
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
  it('merges mixed sync wait + async delivery + native subagents into one unified settled batch', () => {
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
      mkTool('c-d1', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'delegate', to: 'parker:gemini-4-neon', role: 'reviewer', label: 'gemini-ssot-r1' },
        output: JSON.stringify({ workerId: 'w1', provider: 'parker', label: 'gemini-ssot-r1' }),
      }),
      mkTool('c-d2', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'delegate', to: 'codex:gpt-6.3-astra', role: 'reviewer', label: 'codex-ssot-r1' },
        output: JSON.stringify({ workerId: 'w2', provider: 'codex', label: 'codex-ssot-r1' }),
      }),
      mkTool('c-w1', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'wait', workerIds: ['w1', 'w2'] },
        output: JSON.stringify({
          completed: [
            { workerId: 'w1', label: 'gemini-ssot-r1', provider: 'parker', phase: 'completed' },
            {
              workerId: 'w2',
              label: 'codex-ssot-r1',
              provider: 'codex',
              phase: 'failed',
              lastFailure: { detail: 'rate limit' },
            },
          ],
          waitingOnHuman: [],
          stillRunning: [],
        }),
      }),
      mkTool('c-d3', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'delegate', to: 'parker:gemini-4-neon', role: 'reviewer', label: 'gemini-ssot-verify' },
        output: JSON.stringify({ workerId: 'w3', provider: 'parker', label: 'gemini-ssot-verify' }),
      }),
      mkTool('c-w2', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'wait', workerIds: ['w3'] },
        orchWorkers: [{ workerId: 'w3', label: 'gemini-ssot-verify', provider: 'parker', phase: 'completed' }],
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
    const subRows = folded.filter((r) => r.kind === 'subagents')
    expect(subRows).toHaveLength(1)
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

  it('prevents Antigravity detached native subagents from settling prematurely and keeps completed siblings in live wave', () => {
    const parent = mkAgent('p1', { status: 'idle', lastUserMessageAt: '2026-12-28T08:00:00.000Z' })
    const subDone = mkSub('call-s1', { title: 'Scan A', subtitle: 'research', status: 'completed' })
    const subRun = mkSub('call-s2', { title: 'Scan B', subtitle: 'research', status: 'running' })
    const items: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'scan both', at: '2026-12-28T08:00:00.000Z' },
      mkTool('call-s1', 'Subagent', 'sub_agent', 'completed', 'Scan A', {
        subAgentType: 'research',
        description: 'Scan A',
      }),
      mkTool('call-s2', 'Subagent', 'sub_agent', 'completed', 'Scan B', {
        subAgentType: 'research',
        description: 'Scan B',
      }),
      { kind: 'assistant', text: 'Launched both scanners.', at: '2026-12-28T08:00:05.000Z' },
    ]

    const ev = extractLastTurnEvidence(items)
    const livePlan = projectConversationSubagents('p1', parent, [], [subDone, subRun], ev, { running: false })
    expect(livePlan.phase).toBe('active')
    expect(livePlan.suppressLastTurnSettled).toBe(true)
    expect(livePlan.dock.active.map((c) => c.id)).toEqual(['call-s2', 'call-s1'])
    expect(livePlan.dock.runningCount).toBe(1)
    expect(livePlan.dock.doneInActiveCount).toBe(1)

    const liveFolded = foldAs(items, false, {}, 'quiet', {
      dockedSubagents: true,
      liveSubagents: livePlan.suppressLastTurnSettled,
    })
    expect(liveFolded.some((r) => r.kind === 'subagents')).toBe(false)

    const subRunFinished = { ...subRun, status: 'completed' }
    const settledPlan = projectConversationSubagents('p1', parent, [], [subDone, subRunFinished], ev, {
      running: false,
    })
    expect(settledPlan.phase).toBe('settled')
    expect(settledPlan.suppressLastTurnSettled).toBe(false)
    expect(settledPlan.dock.totalActiveCount).toBe(0)

    const settledFolded = foldAs(items, false, {}, 'quiet', {
      dockedSubagents: true,
      liveSubagents: settledPlan.suppressLastTurnSettled,
    })
    expect(settledFolded.filter((r) => r.kind === 'subagents')).toHaveLength(1)
  })

  it('keeps completed turn children visible in synthesizing phase while parent writes final reply', () => {
    const parent = mkAgent('p1', { status: 'running', lastUserMessageAt: '2026-12-28T08:00:00.000Z' })
    const w1 = mkAgent('w1', {
      provider: 'codex',
      status: 'idle',
      lineage: {
        parentAgentId: 'p1',
        role: 'reviewer',
        visibility: 'supervised',
        label: 'Codex Review',
        outcome: 'completed',
      },
    })
    const sub1 = mkSub('call-s1', { title: 'Local Audit', status: 'completed' })
    const items: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'review', at: '2026-12-28T08:00:00.000Z' },
      mkTool('call-s1', 'Subagent', 'sub_agent', 'completed', 'Local Audit', { description: 'Local Audit' }),
      {
        kind: 'user',
        messageId: 'u-del',
        source: 'orchestration',
        text: 'Worker result: Codex Review (codex, completed)',
        orchestration: { workers: [{ workerId: 'w1', label: 'Codex Review', provider: 'codex', status: 'completed' }] },
      },
      { kind: 'assistant', text: 'Synthesizing final summary…' },
    ]
    const ev = extractLastTurnEvidence(items)
    const plan = projectConversationSubagents('p1', parent, [w1], [sub1], ev, { running: true })
    expect(plan.phase).toBe('synthesizing')
    expect(plan.suppressLastTurnSettled).toBe(true)
    expect(plan.dock.active.map((c) => `${c.kind}:${c.id}`).sort()).toEqual(['native:call-s1', 'worker:w1'])
    expect(plan.dock.runningCount).toBe(0)
    expect(plan.dock.doneInActiveCount).toBe(2)
  })

  it('prevents Turn A surviving background native child from duplicating in Turn A settled card while Turn B runs', () => {
    const parent = mkAgent('p1', { status: 'running', lastUserMessageAt: '2026-12-28T08:10:00.000Z' })
    const subX = mkSub('call-x', { title: 'Background X', status: 'running' })
    const subY = mkSub('call-y', { title: 'Finished Y', status: 'completed' })
    const items: Item[] = [
      { kind: 'user', messageId: 'uA', text: 'Turn A', at: '2026-12-28T08:00:00.000Z' },
      mkTool('call-x', 'Subagent', 'sub_agent', 'completed', 'Background X', { description: 'Background X' }),
      mkTool('call-y', 'Subagent', 'sub_agent', 'completed', 'Finished Y', { description: 'Finished Y' }),
      { kind: 'assistant', text: 'Turn A reply', at: '2026-12-28T08:01:00.000Z' },
      { kind: 'user', messageId: 'uB', text: 'Turn B', at: '2026-12-28T08:10:00.000Z' },
      { kind: 'assistant', text: 'Turn B working' },
    ]
    const evB = extractLastTurnEvidence(items)
    const plan = projectConversationSubagents('p1', parent, [], [subX, subY], evB, { running: true })
    expect(plan.dock.active.map((c) => c.id)).toEqual(['call-x'])

    const turnAEntries = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items,
      start: 1,
      end: 4,
      workers: [],
      subagents: [subX, subY],
      providers,
      activeChildKeys: plan.activeChildKeys,
      lastTurnChildKeys: plan.lastTurnChildKeys,
      isLastTurn: false,
    })
    expect(turnAEntries.map((e) => e.key)).toEqual(['native:call-y'])
  })

  it('ignores peer conversation sends and preserves historical turn snapshot outcomes on worker reuse', () => {
    const w1 = mkAgent('w1', {
      provider: 'codex',
      status: 'error',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        label: 'Cache Impl',
        outcome: 'failed',
        diffStat: { additions: 120, deletions: 40, files: ['b.ts'] },
      },
    })
    const items: Item[] = [
      { kind: 'user', messageId: 'uA', text: 'Turn A', at: '2026-12-28T08:00:00.000Z' },
      mkTool('c-peer', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'send', workerId: 'peer-agent-99', prompt: 'Hello peer' },
        output: JSON.stringify({ workerId: 'peer-agent-99', delivery: 'dispatched' }),
      }),
      {
        kind: 'user',
        messageId: 'u-del-A',
        source: 'orchestration',
        text: 'Worker result: Cache Impl (codex, completed)',
        orchestration: {
          workers: [
            {
              workerId: 'w1',
              label: 'Cache Impl',
              provider: 'codex',
              status: 'completed',
              diffStat: { additions: 20, deletions: 3, files: ['a.ts'] },
            },
          ],
        },
      },
      { kind: 'assistant', text: 'Turn A done' },
    ]

    const entries = projectSettledTurnSubagents({
      parentProvider: 'claude',
      items,
      start: 1,
      end: items.length,
      workers: [w1],
      subagents: [],
      providers,
    })
    expect(entries).toHaveLength(1)
    expect(entries[0].key).toBe('worker:w1')
    expect(entries[0].status).toBe('completed')
    expect(entries[0].additions).toBe(20)
    expect(entries[0].deletions).toBe(3)
  })

  it('resolves Swarm, Codex receiverThreadIds, disk-adopted swarm handles, and legacy empty-ID uniqueness cleanly', () => {
    const subSwarm1 = mkSub('call-sw:fix-1', { title: '@fix-1', subtitle: 'swarm · Fix parser', swarm: true })
    const subSwarm2 = mkSub('swarm:cid-2', { title: '@fix-2', subtitle: 'swarm · Fix router', swarm: true })
    const subCodex1 = mkSub('thread-rx-1', { title: 'Audit auth module', status: 'completed' })
    const subCodex2 = mkSub('thread-rx-2', { title: 'Audit billing module', status: 'failed' })
    const dupW1 = mkAgent('w-dup-1', {
      provider: 'codex',
      lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', label: 'Review' },
    })
    const dupW2 = mkAgent('w-dup-2', {
      provider: 'codex',
      lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', label: 'Review' },
    })
    const items: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'run all' },
      mkTool('call-sw', 'Swarm', 'sub_agent', 'completed', '@fix-1, @fix-2 — Repair tests', {
        subAgentType: 'swarm',
        description: '@fix-1, @fix-2 — Repair tests',
      }),
      mkTool('call-codex', 'agent', 'sub_agent', 'completed', 'Audit modules', {
        description: 'Audit modules',
        subagentIds: ['thread-rx-1', 'thread-rx-2'],
      }),
      mkTool('call-swarm-unmatched', 'Swarm', 'sub_agent', 'failed', '@ghost — Broken launch', {
        subAgentType: 'swarm',
        description: '@ghost — Broken launch',
      }),
      {
        kind: 'user',
        messageId: 'u-legacy',
        source: 'orchestration',
        text: 'Worker result: Review (codex, completed)',
      },
      { kind: 'assistant', text: 'All done.' },
    ]

    const entries = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items,
      start: 1,
      end: items.length,
      workers: [dupW1, dupW2],
      subagents: [subSwarm1, subSwarm2, subCodex1, subCodex2],
      providers,
    })

    const sw1 = entries.find((e) => e.key === 'native:call-sw:fix-1')
    const sw2 = entries.find((e) => e.key === 'native:swarm:cid-2')
    const cx1 = entries.find((e) => e.key === 'native:thread-rx-1')
    const cx2 = entries.find((e) => e.key === 'native:thread-rx-2')
    const swGhost = entries.find((e) => e.key === 'native-fallback:call-swarm-unmatched')
    const ambLegacy = entries.find((e) => e.key.startsWith('legacy:'))

    expect(sw1?.nameCtx.roleKey).toBe('Swarm')
    expect(sw1?.detail).toBe('Fix parser')
    expect(sw2?.nameCtx.roleKey).toBe('Swarm')
    expect(sw2?.detail).toBe('Fix router')
    expect(cx1?.clickable).toBe(true)
    expect(cx2?.status).toBe('failed')
    expect(swGhost?.nameCtx.roleKey).toBe('Swarm')
    expect(swGhost?.status).toBe('failed')
    expect(ambLegacy?.clickable).toBe(false)
  })

  it('handles execution_recovery, CLI text wait/delegate extraction, truncated JSON, and streaming stability', () => {
    const recovery = itemOf({
      type: 'user_message',
      source: 'orchestration',
      text: 'Policy denied command.',
      orchestration: { kind: 'execution_recovery', reason: 'policy_denied', attempt: 1 },
    })
    expect(recovery?.kind).toBe('user')
    if (recovery?.kind === 'user') {
      expect(parseOrchestrationDelivery(recovery)).toEqual([])
    }

    const cliWait = mkTool('c-cli-wait', 'Bash', 'shell', 'completed', 'aries worker wait --json w1 w2 w3', {
      command: 'ARIES_AGENT_TOKEN=t /usr/local/bin/aries worker wait w1 w2 w3',
      output:
        '[completed] Alpha (codex) · w1\nAll good.\n[failed] Beta (parker) · w2\n[waiting_human] Gamma (w3) needs approval: shell',
    })
    const cliWorkers = extractOrchestrationToolWorkers(cliWait)
    expect(cliWorkers.map((w) => [w.workerId, w.status, w.hasOutcome])).toEqual([
      ['w1', 'completed', true],
      ['w2', 'failed', true],
      ['w3', 'waiting', false],
    ])

    const cliDel = mkTool(
      'c-cli-del',
      'Bash',
      'shell',
      'completed',
      'aries delegate --to codex --label "My Task" "go"',
      {
        command: 'cd /repo && aries delegate --to codex --label "My Task" "go"',
        output: 'Delegated worker w-99 (codex / gpt-6.3-astra, isolation=worktree, remainingDepth=2)',
      },
    )
    expect(extractOrchestrationToolWorkers(cliDel)).toMatchObject([
      { workerId: 'w-99', provider: 'codex', model: 'gpt-6.3-astra', label: 'My Task' },
    ])

    const baseItems: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'hello' },
      mkTool('c-s1', 'Subagent', 'sub_agent', 'completed', 'Inspect', { description: 'Inspect' }),
      { kind: 'assistant', text: 'Part 1' },
    ]
    const ev1 = extractLastTurnEvidence(baseItems)
    const ev2 = extractLastTurnEvidence([...baseItems.slice(0, 2), { kind: 'assistant', text: 'Part 1 + Part 2' }])
    expect(sameTurnSubagentEvidence(ev1, ev2)).toBe(true)

    const partialNoHuman = collectTurnSubagentEvidence(
      [mkTool('c-s0', 'Subagent', 'sub_agent', 'completed', 'Orphan', { description: 'Orphan' })],
      0,
      0,
      1,
    )
    expect(partialNoHuman.nativeToolIndices).toEqual([0])
  })

  it('deduplicates repeated Codex and Swarm sub_agent calls without phantom fallbacks', () => {
    const sub1 = mkSub('thread-1', { title: 'Audit auth', status: 'completed' })
    const sw1 = mkSub('sw-1', { title: '@fixer', subtitle: 'swarm · Fix tests', swarm: true })
    const swOther = mkSub('sw-2', { title: '@fixer', subtitle: 'swarm · Old turn', swarm: true })
    const items: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'run' },
      mkTool('call-spawn', 'agent', 'sub_agent', 'completed', 'Audit auth', {
        description: 'Audit auth',
        subagentIds: ['thread-1'],
      }),
      mkTool('call-wait', 'agent', 'sub_agent', 'completed', 'Wait for auth', {
        description: 'Wait for auth',
        subagentIds: ['thread-1'],
      }),
      mkTool('call-close', 'agent', 'sub_agent', 'completed', 'Close auth', {
        description: 'Close auth',
        subagentIds: ['thread-1'],
      }),
      mkTool('call-sw-1', 'Swarm', 'sub_agent', 'completed', '@fixer — Fix tests', {
        subAgentType: 'swarm',
        description: '@fixer — Fix tests',
        subagentIds: ['sw-1'],
      }),
      mkTool('call-sw-2', 'Swarm', 'sub_agent', 'completed', '@fixer — Re-check tests', {
        subAgentType: 'swarm',
        description: '@fixer — Re-check tests',
        subagentIds: ['sw-1'],
      }),
      { kind: 'assistant', text: 'Done.' },
    ]

    const entries = projectSettledTurnSubagents({
      parentProvider: 'codex',
      items,
      start: 1,
      end: items.length,
      workers: [],
      subagents: [sub1, sw1, swOther],
      providers,
    })
    expect(entries.map((e) => e.key)).toEqual(['native:thread-1', 'native:sw-1'])
  })

  it('never renders a still-running earlier-turn child as Finished even when referenced in Turn B', () => {
    const parent = mkAgent('p1', { status: 'running', lastUserMessageAt: '2026-12-28T08:10:00.000Z' })
    const wRun = mkAgent('w-run', {
      provider: 'codex',
      status: 'running',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        label: 'Long Build',
        wakeGroupId: 'g1',
      },
    })
    const wDoneInWave = mkAgent('w-done', {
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
    const subRun = mkSub('sub-run', { title: 'Background Scan', status: 'running' })

    const items: Item[] = [
      { kind: 'user', messageId: 'uA', text: 'Turn A', at: '2026-12-28T08:00:00.000Z' },
      mkTool('c-d1', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'delegate', to: 'codex', label: 'Long Build', group: 'g1' },
        output: JSON.stringify({ workerId: 'w-run', provider: 'codex', label: 'Long Build' }),
      }),
      mkTool('c-d2', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'delegate', to: 'claude', label: 'Fast Lint', group: 'g1' },
        output: JSON.stringify({ workerId: 'w-done', provider: 'claude', label: 'Fast Lint' }),
      }),
      mkTool('sub-run', 'Subagent', 'sub_agent', 'completed', 'Background Scan', { description: 'Background Scan' }),
      { kind: 'assistant', text: 'Launched', at: '2026-12-28T08:00:05.000Z' },
      { kind: 'user', messageId: 'uB', text: 'Turn B check', at: '2026-12-28T08:10:00.000Z' },
      mkTool('c-sB', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'send', workerId: 'w-run', prompt: 'status?' },
        output: JSON.stringify({ workerId: 'w-run', delivery: 'queued' }),
      }),
      mkTool('sub-run-b', 'agent', 'sub_agent', 'completed', 'Background Scan', {
        description: 'Background Scan',
        subagentIds: ['sub-run'],
      }),
    ]

    const evB = extractLastTurnEvidence(items)
    const plan = projectConversationSubagents('p1', parent, [wRun, wDoneInWave], [subRun], evB, { running: true })
    expect(plan.activeChildKeys.has('worker:w-run')).toBe(true)
    expect(plan.lastTurnChildKeys.has('worker:w-run')).toBe(true)
    expect(plan.activeChildKeys.has('native:sub-run')).toBe(true)
    expect(plan.lastTurnChildKeys.has('native:sub-run')).toBe(true)

    const turnA = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items,
      start: 1,
      end: 5,
      workers: [wRun, wDoneInWave],
      subagents: [subRun],
      providers,
      activeChildKeys: plan.activeChildKeys,
      liveDockChildKeys: plan.liveDockChildKeys,
      lastTurnChildKeys: plan.lastTurnChildKeys,
      isLastTurn: false,
    })
    expect(turnA.some((e) => e.key === 'worker:w-run')).toBe(false)
    expect(turnA.some((e) => e.key === 'native:sub-run')).toBe(false)

    const itemsNoBEvidence = items.slice(0, 6)
    const evNoB = extractLastTurnEvidence(itemsNoBEvidence)
    const planFallback = projectConversationSubagents('p1', parent, [wRun, wDoneInWave], [subRun], evNoB, {
      running: true,
    })
    expect(planFallback.liveDockChildKeys.has('worker:w-done')).toBe(true)
    const turnAWithFallback = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items: itemsNoBEvidence,
      start: 1,
      end: 5,
      workers: [wRun, wDoneInWave],
      subagents: [subRun],
      providers,
      activeChildKeys: planFallback.activeChildKeys,
      liveDockChildKeys: planFallback.liveDockChildKeys,
      lastTurnChildKeys: planFallback.lastTurnChildKeys,
      isLastTurn: false,
    })
    expect(turnAWithFallback).toEqual([])
  })

  it('prevents reused worker diffStat and failure details from leaking into an earlier settled turn', () => {
    const w1 = mkAgent('w1', {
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
      { kind: 'user', messageId: 'uA', text: 'Turn A' },
      mkTool('c-wA', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'wait', workerIds: ['w1'] },
        output: JSON.stringify({
          completed: [{ workerId: 'w1', label: 'Fixer', provider: 'codex', phase: 'completed' }],
        }),
      }),
      { kind: 'assistant', text: 'Turn A finished' },
      { kind: 'user', messageId: 'uB', text: 'Turn B' },
      mkTool('c-sB', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'send', workerId: 'w1', prompt: 'more work' },
        output: JSON.stringify({ workerId: 'w1', delivery: 'dispatched' }),
      }),
    ]
    const turnA = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items,
      start: 1,
      end: 3,
      workers: [w1],
      subagents: [],
      providers,
      lastTurnChildKeys: new Set(['worker:w1']),
      isLastTurn: false,
    })
    expect(turnA).toHaveLength(1)
    expect(turnA[0].status).toBe('completed')
    expect(turnA[0].additions).toBeUndefined()
    expect(turnA[0].deletions).toBeUndefined()
    expect(turnA[0].detail).toBeUndefined()
  })

  it('handles truncated MCP outputIsError, failed tools, peer sends, and complex shell commands cleanly', () => {
    const truncatedErr = mkTool('c-err', 'aries_orch', 'unknown', 'completed', '', {
      input: { action: 'wait', workerIds: ['w1'] },
      output: '{"content":[{"type":"text","text":"big error...\n…\n...tail',
      outputCut: 4200,
      outputIsError: true,
    })
    expect(isOrchToolFailed(truncatedErr)).toBe(true)
    expect(isDockedSubagentToolItem(truncatedErr)).toBe(false)
    expect(extractOrchestrationToolWorkers(truncatedErr)).toEqual([])

    const failedStatus = mkTool('c-fail', 'aries_orch', 'unknown', 'failed', '', {
      input: { action: 'wait', workerIds: ['w1'] },
      output: 'boom',
    })
    expect(extractOrchestrationToolWorkers(failedStatus)).toEqual([])

    const peerSend = mkTool('c-peer', 'aries_orch', 'unknown', 'completed', '', {
      input: { action: 'send', workerId: 'peer-1', prompt: 'ping' },
      output: JSON.stringify({ workerId: 'peer-1', peer: true, delivery: 'dispatched' }),
    })
    expect(isOrchToolCall(peerSend)).toBe(false)
    expect(isOrchEvidenceTool(peerSend)).toBe(false)
    expect(isDockedSubagentToolItem(peerSend)).toBe(false)
    expect(extractOrchestrationToolWorkers(peerSend)).toEqual([])

    expect(shellOrchestrationAction('/bin/zsh -lc "aries worker wait w1 w2"')).toBe('wait')
    expect(shellOrchestrationAction("cat <<'EOF' | aries delegate --to codex\nDon't break\nEOF")).toBe('delegate')
    expect(shellOrchestrationAction("cat <<'EOF' > doc.md\naries delegate --to codex fake\nEOF")).toBe('')
    expect(shellOrchestrationAction('aries worker \\\n  wait w1')).toBe('wait')
    expect(shellOrchestrationActions('aries worker status && aries worker wait w1')).toEqual(['status', 'wait'])
    expect(shellOrchestrationAction('aries worker status && aries worker wait w1')).toBe('wait')
    expect(shellOrchestrationAction('aries delegate --list')).toBe('targets')
    expect(shellOrchestrationAction('aries delegate --exclude codex --to claude "hi"')).toBe('delegate')

    const pipedWait = mkTool('c-pipe', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker wait w1 w2 | jq .',
      output: '',
    })
    expect(extractOrchestrationToolWorkers(pipedWait).map((w) => w.workerId)).toEqual(['w1', 'w2'])

    const redirWait = mkTool('c-redir', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker wait w1 1> /dev/null',
      output: '',
    })
    expect(extractOrchestrationToolWorkers(redirWait).map((w) => w.workerId)).toEqual(['w1'])

    const parenLabelWait = mkTool('c-paren', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker wait w-3 w-4',
      output: '[waiting_human] Deploy (prod) (w-3) needs approval: shell\n[running] Review (v2) (w-4)',
    })
    expect(extractOrchestrationToolWorkers(parenLabelWait)).toMatchObject([
      { workerId: 'w-3', label: 'Deploy (prod)', status: 'waiting', hasOutcome: false },
      { workerId: 'w-4', label: 'Review (v2)', status: 'running', hasOutcome: false },
    ])

    const readWithQuotedReply = mkTool('c-read', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker read w1',
      output: 'Worker w1 (codex / gpt-5.4) [idle]\n\n[assistant] Saw [failed] Fake (codex) · w2 in logs.',
    })
    expect(extractOrchestrationToolWorkers(readWithQuotedReply).map((w) => w.workerId)).toEqual(['w1'])

    const truncatedPendingInbox = mkTool('c-trunc', 'aries_orch', 'unknown', 'completed', '', {
      input: { action: 'delegate', to: 'codex' },
      output:
        '{"pendingInbox":[{"workerId":"w-unrelated","label":"Old"}],"workerId":"w-real"}\n…\n{"workerId":"w-tail"}',
      outputCut: 5000,
    })
    expect(extractOrchestrationToolWorkers(truncatedPendingInbox).map((w) => w.workerId)).toEqual(['w-real'])

    const waitingWithErrorStatus = mkTool('c-wh', 'aries_orch', 'unknown', 'completed', '', {
      input: { action: 'wait' },
      orchWorkers: [
        { workerId: 'w-done', phase: 'completed', status: 'idle', hasOutcome: true },
        { workerId: 'w-wh', phase: 'waiting_human', status: 'error', hasOutcome: false },
        { workerId: 'w-sr', phase: 'running', status: 'running', hasOutcome: false },
      ],
      output: 'truncated',
      outputCut: 3000,
    })
    expect(
      extractOrchestrationToolWorkers(waitingWithErrorStatus).map((w) => [w.workerId, w.status, w.hasOutcome]),
    ).toEqual([
      ['w-done', 'completed', true],
      ['w-wh', 'waiting', false],
      ['w-sr', 'running', false],
    ])
  })

  it('deduplicates legacy deleted worker deliveries, preserves error detail, sorts transitively, and stabilizes waveKey', () => {
    const items: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'do work' },
      mkTool('c-wait', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'wait', workerIds: ['w-del'] },
        output: JSON.stringify({
          completed: [
            {
              workerId: 'w-del',
              label: 'Deleted Worker',
              provider: 'codex',
              phase: 'failed',
              lastFailure: { detail: 'cargo test failed' },
            },
          ],
        }),
      }),
      mkTool('c-read', 'Bash', 'shell', 'completed', '', {
        command: 'aries worker read w-del',
        output: 'Worker w-del (codex / gpt-5.4) [error]',
      }),
      {
        kind: 'user',
        messageId: 'u-del-legacy',
        source: 'orchestration',
        text: 'Worker result: Deleted Worker (codex, failed)',
      },
      { kind: 'assistant', text: 'Done.' },
    ]
    const entries = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items,
      start: 1,
      end: items.length,
      workers: [],
      subagents: [],
      providers,
    })
    expect(entries).toHaveLength(1)
    expect(entries[0].status).toBe('failed')
    expect(entries[0].detail).toBe('cargo test failed')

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
        input: { action: 'wait', workerIds: ['wC'] },
        output: JSON.stringify({ completed: [{ workerId: 'wC', label: 'C', provider: 'codex', phase: 'completed' }] }),
      }),
      mkTool('c-2', 'Subagent', 'sub_agent', 'completed', 'Unresolved B', { description: 'Unresolved B' }),
      mkTool('c-3', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'wait', workerIds: ['wA'] },
        output: JSON.stringify({ completed: [{ workerId: 'wA', label: 'A', provider: 'codex', phase: 'completed' }] }),
      }),
    ]
    const asc = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items: mixedItems,
      start: 1,
      end: mixedItems.length,
      workers: [wA, wC],
      subagents: [],
      providers,
      sortOrder: 'asc',
    })
    const desc = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items: mixedItems,
      start: 1,
      end: mixedItems.length,
      workers: [wA, wC],
      subagents: [],
      providers,
      sortOrder: 'desc',
    })
    expect(asc.map((e) => e.key)).toEqual(['worker:wA', 'worker:wC', 'native-fallback:c-2'])
    expect(desc.map((e) => e.key)).toEqual(['worker:wC', 'worker:wA', 'native-fallback:c-2'])

    const parent = mkAgent('p1', { status: 'running' })
    const tailTurn: Item[] = [
      { kind: 'user', messageId: 'u-tail', text: 'tail' },
      mkTool('c-t', 'Subagent', 'sub_agent', 'running', 'Scan', { description: 'Scan' }),
    ]
    const prepended: Item[] = [
      { kind: 'user', messageId: 'u-old', text: 'old' },
      { kind: 'assistant', text: 'old reply' },
      ...tailTurn,
    ]
    const planBefore = projectConversationSubagents('p1', parent, [], [], extractLastTurnEvidence(tailTurn), {
      running: true,
    })
    const planAfter = projectConversationSubagents('p1', parent, [], [], extractLastTurnEvidence(prepended), {
      running: true,
    })
    expect(planAfter.waveKey).toBe(planBefore.waveKey)
  })

  it('keeps turnEnd on top-placed duration mode, excludes docked tools from workTally, and separates waiting-on-subworkers from waiting-approval', () => {
    const items: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'apply', at: '2026-12-28T08:00:00.000Z' },
      { kind: 'reasoning', text: 'Thinking about delegation' },
      mkTool('c-d', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'delegate', to: 'codex' },
        output: JSON.stringify({ workerId: 'w1', provider: 'codex' }),
      }),
      { kind: 'assistant', text: 'Applied changes.', at: '2026-12-28T08:01:00.000Z' },
      mkTool('c-apply', 'Bash', 'shell', 'completed', 'aries worker apply w1', {
        command: 'aries worker apply w1',
        output: 'Applied worker w1',
      }),
    ]
    const folded = foldAs(items, false, {}, 'quiet', { dockedSubagents: true, turnDuration: 'top-left' })
    const replyRow = folded.find((r) => r.kind === 'item' && r.index === 3)
    expect(replyRow?.kind === 'item' && replyRow.turnEnd).toBe(true)

    const [tlDocked] = workTally(items, 1, 3, true)
    expect(tlDocked.calls).toBe(0)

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

  it('handles chained read, mixed send+wait, explicit wait reply filtering, non-JSON MCP content, error phase, and prose pendingInbox', () => {
    const chainedReads = mkTool('c-reads', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker read w1 && aries worker read w2',
      output:
        'Worker w1 (codex / gpt-5.4) [idle]\n\n[assistant] Saw [failed] Fake (codex) · w3\nWorker w2 (claude / sonnet) [completed]\nDone.',
    })
    expect(extractOrchestrationToolWorkers(chainedReads).map((w) => [w.workerId, w.status, w.sourceAction])).toEqual([
      ['w1', undefined, 'read'],
      ['w2', 'completed', 'read'],
    ])

    const mixedSendWait = mkTool('c-sw', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker send peer-1 "hi" && aries worker wait w2',
      output: 'Sent to worker peer-1 (dispatched)\n[completed] Build (codex) · w2\n[failed] Fake (codex) · w99',
    })
    expect(extractOrchestrationToolWorkers(mixedSendWait).map((w) => [w.workerId, w.sourceAction, w.status])).toEqual([
      ['peer-1', 'send', undefined],
      ['w2', 'wait', 'completed'],
    ])

    const mcpTextContent = mkTool('c-mcp-txt', 'aries_orch', 'unknown', 'completed', '', {
      input: { action: 'wait' },
      output: { content: [{ type: 'text', text: '[error] Build (claude) · w-err' }] },
    })
    expect(extractOrchestrationToolWorkers(mcpTextContent)).toMatchObject([
      { workerId: 'w-err', status: 'failed', phase: 'failed', hasOutcome: true },
    ])

    const prosePending = mkTool('c-prose', 'aries_orch', 'unknown', 'completed', '', {
      input: { action: 'delegate', to: 'codex' },
      output:
        '{"note":"mentions \\"pendingInbox\\" in prose","pendingInbox":[{"workerId":"w-old"}],"workerId":"w-new"}\n…\ntail',
      outputCut: 3000,
    })
    expect(extractOrchestrationToolWorkers(prosePending).map((w) => w.workerId)).toEqual(['w-new'])

    const mcpErrSummary = summarize([
      mkTool('c-mcp-err', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'wait' },
        output: 'truncated error',
        outputCut: 4000,
        outputIsError: true,
      }),
    ])
    expect(mcpErrSummary.failed).toBe(1)
  })

  it('keeps distinct legacy same-label deliveries, deduplicates unloaded explicit subagentIds, and isolates multi-turn worker reuse', () => {
    const legacyItems: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'run' },
      {
        kind: 'user',
        messageId: 'u-coal',
        source: 'orchestration',
        text: 'Coalesced results from 2 workers\n- Review (codex) · failed\n- Review (codex) · completed',
      },
    ]
    const legacyEntries = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items: legacyItems,
      start: 1,
      end: legacyItems.length,
      workers: [],
      subagents: [],
      providers,
    })
    expect(legacyEntries).toHaveLength(2)
    expect(legacyEntries.map((e) => e.status)).toEqual(['failed', 'completed'])

    const otherSameTitle = mkSub('thread-other', { title: 'Audit auth', status: 'completed' })
    const unloadedExplicitItems: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'run' },
      mkTool('c-1', 'agent', 'sub_agent', 'completed', 'Audit auth', {
        description: 'Audit auth',
        subagentIds: ['thread-missing'],
      }),
      mkTool('c-2', 'agent', 'sub_agent', 'completed', 'Audit auth', {
        description: 'Audit auth',
        subagentIds: ['thread-missing'],
      }),
    ]
    const unloadedEntries = projectSettledTurnSubagents({
      parentProvider: 'codex',
      items: unloadedExplicitItems,
      start: 1,
      end: unloadedExplicitItems.length,
      workers: [],
      subagents: [otherSameTitle],
      providers,
    })
    expect(unloadedEntries).toHaveLength(1)
    expect(unloadedEntries[0].key).toBe('native-fallback:thread-missing')
    expect(unloadedEntries[0].clickable).toBe(false)

    const wReuse = mkAgent('w1', {
      provider: 'codex',
      status: 'idle',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        label: 'Fixer',
        outcome: 'completed',
        diffStat: { additions: 50, deletions: 10, files: ['b.ts'] },
      },
    })
    const threeTurnItems: Item[] = [
      { kind: 'user', messageId: 'uA', text: 'Turn A', at: '2026-12-28T08:00:00.000Z' },
      mkTool('c-A', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'wait', workerIds: ['w1'] },
        output: JSON.stringify({
          completed: [{ workerId: 'w1', label: 'Fixer', provider: 'codex', phase: 'completed' }],
        }),
      }),
      { kind: 'assistant', text: 'A done', at: '2026-12-28T08:01:00.000Z' },
      { kind: 'user', messageId: 'uB', text: 'Turn B', at: '2026-12-28T08:05:00.000Z' },
      mkTool('c-B', 'aries_orch', 'unknown', 'completed', '', {
        input: { action: 'send', workerId: 'w1', prompt: 'edit b.ts' },
        output: JSON.stringify({ workerId: 'w1', delivery: 'dispatched' }),
      }),
      { kind: 'assistant', text: 'B done', at: '2026-12-28T08:06:00.000Z' },
      { kind: 'user', messageId: 'uC', text: 'Turn C', at: '2026-12-28T08:10:00.000Z' },
      { kind: 'assistant', text: 'C done', at: '2026-12-28T08:11:00.000Z' },
    ]
    const turnAFromC = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items: threeTurnItems,
      start: 1,
      end: 3,
      workers: [wReuse],
      subagents: [],
      providers,
      lastTurnChildKeys: new Set(),
      isLastTurn: false,
    })
    expect(turnAFromC).toHaveLength(1)
    expect(turnAFromC[0].additions).toBeUndefined()
    expect(turnAFromC[0].deletions).toBeUndefined()

    const parent = mkAgent('p1', { status: 'running', lastUserMessageAt: '2026-12-28T08:10:00.000Z' })
    const wOldDone = mkAgent('w-old', {
      provider: 'claude',
      status: 'idle',
      updatedAt: '2026-12-28T08:02:00.000Z',
      lineage: {
        parentAgentId: 'p1',
        role: 'worker',
        visibility: 'supervised',
        wakeGroupId: 'g1',
        outcome: 'completed',
      },
    })
    const wStillRun = mkAgent('w-run', {
      provider: 'codex',
      status: 'running',
      updatedAt: '2026-12-28T08:10:05.000Z',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', wakeGroupId: 'g1' },
    })
    const turnBEmpty: Item[] = [
      { kind: 'user', messageId: 'uA', text: 'A', at: '2026-12-28T08:00:00.000Z' },
      { kind: 'assistant', text: 'A reply', at: '2026-12-28T08:02:00.000Z' },
      { kind: 'user', messageId: 'uB', text: 'B', at: '2026-12-28T08:10:00.000Z' },
    ]
    const planB = projectConversationSubagents(
      'p1',
      parent,
      [wOldDone, wStillRun],
      [],
      extractLastTurnEvidence(turnBEmpty),
      {
        running: true,
        humanTurnStartAt: '2026-12-28T08:10:00.000Z',
      },
    )
    expect(planB.dock.active.map((c) => c.id)).toEqual(['w-run'])
  })

  it('merges same-worker send+wait CLI outcomes, protects partial legacy survivors, partial explicit subagentIds, dynamic $wid targets, and non-MCP shell JSON output', () => {
    const sameWorkerSendWait = mkTool('c-sw-same', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker send w1 "Continue" && aries worker wait w1',
      output: 'Sent to worker w1 (dispatched)\n[failed] Build (codex) · w1',
    })
    expect(extractOrchestrationToolWorkers(sameWorkerSendWait)).toMatchObject([
      { workerId: 'w1', label: 'Build', provider: 'codex', status: 'failed', sourceAction: 'wait', hasOutcome: true },
    ])
    const archivedSameEntries = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items: [{ kind: 'user', messageId: 'u1', text: 'go' }, sameWorkerSendWait],
      start: 1,
      end: 2,
      workers: [],
      subagents: [],
      providers,
    })
    expect(archivedSameEntries).toHaveLength(1)
    expect(archivedSameEntries[0].status).toBe('failed')

    const survivingReview = mkAgent('w-surviving', {
      provider: 'codex',
      status: 'idle',
      lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', label: 'Review' },
    })
    const partialSurvivorItems: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'run' },
      {
        kind: 'user',
        messageId: 'u-coal',
        source: 'orchestration',
        text: 'Coalesced results from 2 workers\n- Review (codex) · failed\n- Review (codex) · completed',
      },
    ]
    const partialSurvivorEntries = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items: partialSurvivorItems,
      start: 1,
      end: 2,
      workers: [survivingReview],
      subagents: [],
      providers,
    })
    expect(partialSurvivorEntries).toHaveLength(2)
    expect(partialSurvivorEntries.map((e) => e.status)).toEqual(['failed', 'completed'])

    const loadedS1 = mkSub('s1', { title: 'Sub 1', status: 'completed' })
    const partialExplicitItems: Item[] = [
      { kind: 'user', messageId: 'u1', text: 'run' },
      mkTool('c-part', 'agent', 'sub_agent', 'completed', 'Batch', {
        description: 'Batch',
        subagentIds: ['s1', 's2'],
      }),
    ]
    const partialExplicit = projectSettledTurnSubagents({
      parentProvider: 'codex',
      items: partialExplicitItems,
      start: 1,
      end: 2,
      workers: [],
      subagents: [loadedS1],
      providers,
    })
    expect(partialExplicit.map((e) => e.key)).toEqual(['native:s1', 'native-fallback:s2'])

    const dynamicVarWait = mkTool('c-dyn', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker wait "$wid"',
      output: '[completed] Build (codex) · w-actual',
    })
    expect(extractOrchestrationToolWorkers(dynamicVarWait).map((w) => w.workerId)).toEqual(['w-actual'])

    const dynamicVarEmpty = mkTool('c-dyn-empty', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker wait "$wid"',
      output: '',
    })
    expect(extractOrchestrationToolWorkers(dynamicVarEmpty)).toEqual([])

    const normalShellWithIsErrorJson = mkTool('c-cat', 'Bash', 'shell', 'completed', 'cat fixture.json', {
      command: 'cat fixture.json',
      output: '{"isError":true,"note":"test fixture"}',
    })
    expect(isOrchToolFailed(normalShellWithIsErrorJson)).toBe(false)
    expect(summarize([normalShellWithIsErrorJson]).failed).toBe(0)

    const mixedTextAndJson = mkTool('c-mix-json', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker send w1 "Continue" && aries worker wait w1 w2 --json',
      output: [
        'Sent to worker w1 (dispatched)',
        'Next: wait for completion.',
        JSON.stringify(
          {
            completed: [
              { workerId: 'w1', label: 'Build', provider: 'codex', phase: 'failed', error: 'exit 1' },
              { workerId: 'w2', label: 'Tests', provider: 'claude', phase: 'completed' },
            ],
            waitingOnHuman: [],
            stillRunning: [],
          },
          null,
          2,
        ),
      ].join('\n'),
    })
    expect(extractOrchestrationToolWorkers(mixedTextAndJson)).toMatchObject([
      { workerId: 'w1', label: 'Build', provider: 'codex', status: 'failed', sourceAction: 'wait', hasOutcome: true },
      {
        workerId: 'w2',
        label: 'Tests',
        provider: 'claude',
        status: 'completed',
        sourceAction: 'wait',
        hasOutcome: true,
      },
    ])

    const multiJsonDelegates = mkTool('c-multi-del', 'Bash', 'shell', 'completed', '', {
      command: 'aries delegate --to codex --json "A" && aries delegate --to claude --json "B"',
      output: `${JSON.stringify({ workerId: 'w-a', provider: 'codex', isolation: 'shared-readonly' }, null, 2)}\n${JSON.stringify({ workerId: 'w-b', provider: 'claude', isolation: 'worktree' }, null, 2)}`,
    })
    expect(extractOrchestrationToolWorkers(multiJsonDelegates).map((w) => [w.workerId, w.sourceAction])).toEqual([
      ['w-a', 'delegate'],
      ['w-b', 'delegate'],
    ])

    const briefSendAndRead = mkTool('c-brief-sr', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker send peer-1 "hi" && aries worker read w-arch',
      orchWorkers: [
        { workerId: 'peer-1', sourceAction: 'send', hasOutcome: false },
        { workerId: 'w-arch', provider: 'codex', status: 'completed', sourceAction: 'read', hasOutcome: true },
      ],
      output: 'Sent to worker peer-1...\n…\ntruncated',
      outputCut: 3500,
    })
    const srEntries = projectSettledTurnSubagents({
      parentProvider: 'antigravity',
      items: [{ kind: 'user', messageId: 'u1', text: 'go' }, briefSendAndRead],
      start: 1,
      end: 2,
      workers: [],
      subagents: [],
      providers,
    })
    expect(srEntries.map((e) => [e.key, e.status])).toEqual([['worker:w-arch', 'completed']])

    const statusJsonThenWait = mkTool('c-st-wait', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker status --json && aries worker wait w1',
      output: `${JSON.stringify({ workers: [{ workerId: 'w0', status: 'idle' }] }, null, 2)}\n[completed] Build (codex) · w1`,
    })
    expect(extractOrchestrationToolWorkers(statusJsonThenWait)).toMatchObject([
      {
        workerId: 'w1',
        label: 'Build',
        provider: 'codex',
        status: 'completed',
        sourceAction: 'wait',
        hasOutcome: true,
      },
    ])

    const readJsonFailThenRetryWaitSuccess = mkTool('c-chrono', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker read w1 --json && aries worker send w1 "Retry" && aries worker wait w1',
      output: [
        JSON.stringify(
          {
            workerId: 'w1',
            provider: 'codex',
            status: 'error',
            phase: 'failed',
            error: 'old failure',
            messages: [],
          },
          null,
          2,
        ),
        'Sent to worker w1 (dispatched)',
        '[completed] Build (codex) · w1',
      ].join('\n'),
    })
    expect(extractOrchestrationToolWorkers(readJsonFailThenRetryWaitSuccess)).toMatchObject([
      {
        workerId: 'w1',
        label: 'Build',
        provider: 'codex',
        status: 'completed',
        phase: 'completed',
        sourceAction: 'wait',
        hasOutcome: true,
        error: undefined,
      },
    ])

    const waitWithEmbeddedJsonExample = mkTool('c-emb-filter', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker wait w1',
      output: [
        '[completed] Build (codex) · w1',
        'Example payload from docs:',
        JSON.stringify({ workerId: 'w-example', provider: 'claude', status: 'failed', messages: [] }, null, 2),
      ].join('\n'),
    })
    expect(extractOrchestrationToolWorkers(waitWithEmbeddedJsonExample).map((w) => w.workerId)).toEqual(['w1'])

    const peerJsonThenWait = mkTool('c-peer-wait', 'Bash', 'shell', 'completed', '', {
      command: 'aries worker send peer-1 --json "hi" && aries worker wait w1',
      output: `${JSON.stringify({ workerId: 'peer-1', peer: true, delivery: 'dispatched' }, null, 2)}\n[completed] Build (codex) · w1`,
    })
    expect(extractOrchestrationToolWorkers(peerJsonThenWait)).toMatchObject([
      {
        workerId: 'w1',
        label: 'Build',
        provider: 'codex',
        status: 'completed',
        sourceAction: 'wait',
        hasOutcome: true,
      },
    ])
  })
})
