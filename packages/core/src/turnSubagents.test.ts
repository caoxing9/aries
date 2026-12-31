import { describe, expect, it } from 'vitest'
import type { Subagent } from './conversation'
import { foldAs, summarize, workTally } from './fold'
import { type Agent, type Provider, agentOf, permissionOf } from './model'
import { formatChildName, isChildRunning, isChildWaiting } from './subagents'
import { type Item, pageOf } from './timeline'
import {
  childLifecycle,
  hydrateLiveSubagentDock,
  isChildActive,
  isCompletedOrchSettleTool,
  isDockedSubagentToolItem,
  isOrchEvidenceTool,
  isOrchToolCall,
  isOrchToolFailed,
  type LiveSubagentsProjection,
  mergeTurnSubagentsSnapshot,
  sameTurnSubagentEntries,
  sortTurnSubagents,
  type TurnSubagent,
  type TurnSubagentsGroup,
  type TurnSubagentsSnapshot,
  turnSubagentsSnapshotOf,
  turnSubagentToNameCtx,
  turnSubagentToOrigin,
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

function mkEntry(key: string, overrides: Partial<TurnSubagent> = {}): TurnSubagent {
  return {
    key,
    kind: 'worker',
    status: 'completed',
    origin: 'worker',
    title: key,
    provider: 'codex',
    clickable: true,
    firstSeenOrder: 0,
    ...overrides,
  }
}

function mkLive(overrides: Partial<LiveSubagentsProjection> = {}): LiveSubagentsProjection {
  return {
    phase: 'hidden',
    crownMode: 'hidden',
    suppressLastTurnSettled: false,
    waitingOnWorkers: false,
    waveKey: 'p1:empty:idle',
    active: [],
    completedKeys: [],
    runningCount: 0,
    waitingCount: 0,
    doneInActiveCount: 0,
    totalActiveCount: 0,
    completedCount: 0,
    ...overrides,
  }
}

function mkSnapshot(overrides: Partial<TurnSubagentsSnapshot> = {}): TurnSubagentsSnapshot {
  return {
    parentAgentId: 'p1',
    epoch: 'ep1',
    revision: 1,
    live: mkLive(),
    turns: {},
    ...overrides,
  }
}

function mkGroup(
  turnKey: string,
  entries: TurnSubagent[],
  overrides: Partial<TurnSubagentsGroup> = {},
): TurnSubagentsGroup {
  return {
    turnKey,
    startSeq: 1,
    endSeq: 5,
    hasRunningTool: false,
    entries,
    ...overrides,
  }
}

describe('turnSubagents wire codec and merge guards', () => {
  it('parses canonical TurnSubagentsSnapshot payloads and rejects malformed inputs', () => {
    expect(turnSubagentsSnapshotOf(null)).toBeUndefined()
    expect(turnSubagentsSnapshotOf({})).toBeUndefined()
    expect(turnSubagentsSnapshotOf({ parentAgentId: 'p1', epoch: 'e1', revision: -1, live: {} })).toBeUndefined()
    expect(turnSubagentsSnapshotOf({ parentAgentId: 'p1', epoch: 123, revision: 1, live: {} })).toBeUndefined()

    const parsed = turnSubagentsSnapshotOf({
      parentAgentId: 'p1',
      epoch: '',
      revision: 3,
      live: {
        phase: 'active',
        crownMode: 'group',
        suppressLastTurnSettled: true,
        waitingOnWorkers: true,
        waveKey: 'p1:u:m1:live',
        active: [
          {
            key: 'w:w1',
            kind: 'worker',
            childId: 'w1',
            seq: 1,
            status: 'waiting',
            origin: 'review',
            title: 'Audit auth',
            provider: 'codex',
            model: 'openai/gpt-5.4',
            role: 'Review',
            agentRoleName: 'reviewer',
            detail: 'Waiting approval',
            additions: 12,
            deletions: 4,
            clickable: true,
            firstSeenOrder: 2,
          },
          { key: '', kind: 'worker' },
        ],
        completedKeys: ['n:sub-1', 42],
        runningCount: 1,
        waitingCount: 1,
        doneInActiveCount: 0,
        totalActiveCount: 2,
        completedCount: 1,
        waitingChildKey: 'w:w1',
      },
      turns: {
        'u:m1': {
          turnKey: 'u:m1',
          startSeq: 1,
          endSeq: 6,
          hasRunningTool: false,
          entries: [
            {
              key: 'u:n:0:call-1',
              kind: 'native',
              status: 'completed',
              origin: 'swarm',
              title: '@researcher',
              provider: 'antigravity',
              role: 'Swarm',
              clickable: false,
              firstSeenOrder: 1,
            },
          ],
        },
      },
    })

    expect(parsed).toEqual({
      parentAgentId: 'p1',
      epoch: '',
      revision: 3,
      live: {
        phase: 'active',
        crownMode: 'group',
        suppressLastTurnSettled: true,
        waitingOnWorkers: true,
        waveKey: 'p1:u:m1:live',
        active: [
          {
            key: 'w:w1',
            kind: 'worker',
            childId: 'w1',
            seq: 1,
            status: 'waiting',
            origin: 'review',
            title: 'Audit auth',
            provider: 'codex',
            model: 'openai/gpt-5.4',
            role: 'Review',
            agentRoleName: 'reviewer',
            detail: 'Waiting approval',
            additions: 12,
            deletions: 4,
            clickable: true,
            firstSeenOrder: 2,
          },
        ],
        completedKeys: ['n:sub-1'],
        runningCount: 1,
        waitingCount: 1,
        doneInActiveCount: 0,
        totalActiveCount: 2,
        completedCount: 1,
        waitingChildKey: 'w:w1',
      },
      turns: {
        'u:m1': {
          turnKey: 'u:m1',
          startSeq: 1,
          endSeq: 6,
          hasRunningTool: false,
          entries: [
            {
              key: 'u:n:0:call-1',
              kind: 'native',
              status: 'completed',
              origin: 'swarm',
              title: '@researcher',
              provider: 'antigravity',
              role: 'Swarm',
              clickable: false,
              firstSeenOrder: 1,
            },
          ],
        },
      },
    })
    const entry = parsed!.live.active[0]
    expect(formatChildName(turnSubagentToNameCtx(entry, providers))).toBe('#1 reviewer · Audit auth')
    expect(sameTurnSubagentEntries([entry], [{ ...entry, agentRoleName: 'QA' }])).toBe(false)
  })

  it('guards out-of-order revisions, replaces on epoch bump, and merges older/page turns cleanly', () => {
    const turn1 = mkGroup('u:m1', [mkEntry('w:w1', { childId: 'w1', seq: 1 })], { startSeq: 1, endSeq: 3 })
    const turn2v1 = mkGroup('u:m2', [mkEntry('w:w2', { childId: 'w2', seq: 2, clickable: true })], {
      startSeq: 4,
      endSeq: 7,
    })
    const turn2v2 = mkGroup('u:m2', [mkEntry('w:w2', { childId: undefined, seq: undefined, clickable: false })], {
      startSeq: 4,
      endSeq: 7,
    })

    const cur = mkSnapshot({
      epoch: 'ep1',
      revision: 5,
      live: mkLive({ phase: 'active', totalActiveCount: 1 }),
      turns: { 'u:m2': turn2v2 },
    })

    const staleSameTurns = mkSnapshot({
      epoch: 'ep1',
      revision: 4,
      live: mkLive({ phase: 'settled' }),
      turns: { 'u:m2': turn2v1 },
    })
    expect(mergeTurnSubagentsSnapshot(cur, staleSameTurns, 'replace')).toBe(cur)

    const staleWithMissingOlderTurn = mkSnapshot({
      epoch: 'ep1',
      revision: 4,
      live: mkLive({ phase: 'settled' }),
      turns: { 'u:m1': turn1, 'u:m2': turn2v1 },
    })
    const mergedStale = mergeTurnSubagentsSnapshot(cur, staleWithMissingOlderTurn, 'replace')!
    expect(mergedStale).toBe(cur)
    expect(mergedStale.turns['u:m1']).toBeUndefined()
    expect(mergeTurnSubagentsSnapshot(cur, staleWithMissingOlderTurn, 'page')).toBe(cur)

    const olderPage = mkSnapshot({
      epoch: 'ep1',
      revision: 6,
      live: mkLive({ phase: 'hidden' }),
      turns: { 'u:m1': turn1, 'u:m2': turn2v1 },
    })
    const afterOlder = mergeTurnSubagentsSnapshot(cur, olderPage, 'older')!
    expect(afterOlder.revision).toBe(5)
    expect(afterOlder.live.phase).toBe('active')
    expect(afterOlder.turns['u:m1']).toBe(turn1)
    expect(afterOlder.turns['u:m2']).toBe(turn2v2)

    const olderWrongEpoch = mkSnapshot({ epoch: 'ep0', revision: 99, turns: { 'u:m0': turn1 } })
    expect(mergeTurnSubagentsSnapshot(cur, olderWrongEpoch, 'older')).toBe(cur)

    const pageUpdate = mkSnapshot({
      epoch: 'ep1',
      revision: 6,
      live: mkLive({ phase: 'settled' }),
      turns: { 'u:m2': turn2v1 },
    })
    const afterPage = mergeTurnSubagentsSnapshot(afterOlder, pageUpdate, 'page')!
    expect(afterPage.revision).toBe(6)
    expect(afterPage.live.phase).toBe('settled')
    expect(afterPage.turns['u:m1']).toBe(turn1)
    expect(afterPage.turns['u:m2']).toBe(turn2v1)

    const fullPush = mkSnapshot({
      epoch: 'ep1',
      revision: 7,
      live: mkLive({ phase: 'hidden' }),
      turns: { 'u:m2': turn2v2 },
    })
    const afterPush = mergeTurnSubagentsSnapshot(afterPage, fullPush, 'replace')!
    expect(afterPush).toBe(fullPush)
    expect(afterPush.turns['u:m1']).toBeUndefined()

    const rewound = mkSnapshot({ epoch: 'ep2', revision: 1, live: mkLive({ phase: 'hidden' }), turns: {} })
    expect(mergeTurnSubagentsSnapshot(afterPush, rewound, 'replace')).toBe(rewound)
  })
})

describe('turnSubagents sorting, presentation helpers, and live dock hydration', () => {
  it('sorts entries by seq asc/desc with unnumbered rows last and firstSeenOrder tie-break', () => {
    const a = mkEntry('w:wA', { seq: 1, firstSeenOrder: 5 })
    const c = mkEntry('w:wC', { seq: 2, firstSeenOrder: 1 })
    const u1 = mkEntry('u:n:0:c1', { kind: 'native', origin: 'native', clickable: false, firstSeenOrder: 2 })
    const u2 = mkEntry('u:n:0:c2', { kind: 'native', origin: 'native', clickable: false, firstSeenOrder: 4 })

    expect(sortTurnSubagents([c, u2, a, u1], 'asc').map((e) => e.key)).toEqual(['w:wA', 'w:wC', 'u:n:0:c1', 'u:n:0:c2'])
    expect(sortTurnSubagents([c, u2, a, u1], 'desc').map((e) => e.key)).toEqual([
      'w:wC',
      'w:wA',
      'u:n:0:c2',
      'u:n:0:c1',
    ])
  })

  it('maps TurnSubagentOrigin to ChildOrigin and builds ChildNameFormatContext cleanly', () => {
    expect(turnSubagentToOrigin({ origin: 'swarm' })).toEqual({ nativeKind: 'swarm', badge: 'Swarm' })
    expect(turnSubagentToOrigin({ origin: 'native' })).toEqual({ nativeKind: 'subagent', badge: 'Native' })
    expect(turnSubagentToOrigin({ origin: 'review' })).toEqual({ badge: 'Review' })
    expect(turnSubagentToOrigin({ origin: 'side' })).toEqual({ badge: 'Side chat' })
    expect(turnSubagentToOrigin({ origin: 'compare' })).toEqual({ badge: 'Compare' })
    expect(turnSubagentToOrigin({ origin: 'standalone' })).toEqual({ badge: 'Standalone' })
    expect(turnSubagentToOrigin({ origin: 'worker' })).toEqual({})

    expect(
      turnSubagentToNameCtx(
        mkEntry('w:w1', {
          seq: 2,
          origin: 'review',
          role: 'Review',
          title: 'Auth audit',
          provider: 'codex',
          model: 'openai/gpt-5.4',
        }),
        providers,
        'Sub-agent',
      ),
    ).toEqual({
      seq: 2,
      roleKey: 'Review',
      rawTitle: 'Auth audit',
      providerLabel: 'Codex',
      modelLabel: 'gpt-5.4',
    })

    expect(
      turnSubagentToNameCtx(
        mkEntry('u:n:0:s1', {
          kind: 'native',
          origin: 'swarm',
          title: '',
          provider: '',
          clickable: false,
        }),
        providers,
        'Sub-agent',
      ),
    ).toEqual({
      roleKey: 'Swarm',
      rawTitle: 'Sub-agent',
    })
  })

  it('hydrates live Agent and Subagent references using w:/n: keys, childId, sortOrder, and waitingChildKey', () => {
    expect(hydrateLiveSubagentDock(undefined, 'p1', 'antigravity', [], [])).toMatchObject({
      active: [],
      completed: [],
      crownMode: 'hidden',
      hasSubagents: false,
    })

    const w1 = mkAgent('w1', {
      provider: 'codex',
      status: 'running',
      createdAt: '2026-12-28T08:01:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', label: 'First' },
    })
    const w2 = mkAgent('w2', {
      provider: 'claude',
      status: 'running',
      createdAt: '2026-12-28T08:02:00.000Z',
      pending: [permissionOf({ id: 'perm-1', title: 'Run shell', kind: 'shell' })!],
      lineage: { parentAgentId: 'p1', role: 'reviewer', visibility: 'supervised', label: 'Needs approval' },
    })
    const wDone = mkAgent('w3', {
      provider: 'parker',
      status: 'idle',
      createdAt: '2026-12-28T08:03:00.000Z',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', label: 'Done worker' },
    })
    const sub1 = mkSub('s1', { title: 'Explore', status: 'running' })
    const subDone = mkSub('s2', { title: 'Swarm done', status: 'completed', swarm: true })

    const live = mkLive({
      phase: 'active',
      crownMode: 'group',
      suppressLastTurnSettled: true,
      waitingOnWorkers: true,
      waveKey: 'p1:u:m1:live',
      active: [
        mkEntry('w:w1', { childId: 'w1', seq: 1, status: 'running', provider: 'codex' }),
        mkEntry('w:w2', { childId: 'w2', seq: 2, status: 'waiting', provider: 'claude' }),
        mkEntry('n:s1', {
          kind: 'native',
          childId: 's1',
          seq: 4,
          status: 'running',
          origin: 'native',
          provider: 'antigravity',
        }),
      ],
      completedKeys: ['w:w3', 'n:s2'],
      runningCount: 2,
      waitingCount: 1,
      doneInActiveCount: 0,
      totalActiveCount: 3,
      completedCount: 2,
      waitingChildKey: 'w:w2',
    })

    const dockAsc = hydrateLiveSubagentDock(live, 'p1', 'antigravity', [w1, w2, wDone], [sub1, subDone], 'asc')
    expect(dockAsc.crownMode).toBe('group')
    expect(dockAsc.hasSubagents).toBe(true)
    expect(dockAsc.waitingChild?.id).toBe('w2')
    expect(dockAsc.active.map((c) => c.id)).toEqual(['w2', 'w1', 's1'])
    expect(dockAsc.completed.map((c) => c.id)).toEqual(['s2', 'w3'])

    const dockDesc = hydrateLiveSubagentDock(live, 'p1', 'antigravity', [w1, w2, wDone], [sub1, subDone], 'desc')
    expect(dockDesc.active.map((c) => c.id)).toEqual(['w2', 's1', 'w1'])

    const unhydrated = hydrateLiveSubagentDock(
      mkLive({
        phase: 'active',
        crownMode: 'single',
        active: [mkEntry('w:missing', { childId: 'missing', status: 'running' })],
        runningCount: 1,
        totalActiveCount: 1,
      }),
      'p1',
      'antigravity',
      [],
      [],
    )
    expect(unhydrated.active).toEqual([])
    expect(unhydrated.totalActiveCount).toBe(0)
    expect(unhydrated.crownMode).toBe('hidden')
  })

  it('compares TurnSubagent entry arrays by reference and field equality', () => {
    const a = [mkEntry('w:w1', { childId: 'w1', seq: 1, additions: 3, deletions: 1 })]
    expect(sameTurnSubagentEntries(a, a)).toBe(true)
    expect(sameTurnSubagentEntries(a, [{ ...a[0] }])).toBe(true)
    expect(sameTurnSubagentEntries(a, [{ ...a[0], clickable: false }])).toBe(false)
    expect(sameTurnSubagentEntries(a, [])).toBe(false)
  })
})

describe('turnSubagents canonical predicates and foldAs snapshot integration', () => {
  it('classifies canonical detail.orch predicates, canceled tools, MCP errors, and child lifecycle', () => {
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
    })
    expect(isOrchToolCall(failedMcp)).toBe(true)
    expect(isOrchEvidenceTool(failedMcp)).toBe(true)
    expect(isOrchToolFailed(failedMcp)).toBe(true)
    expect(isDockedSubagentToolItem(failedMcp)).toBe(false)
    expect(summarize([failedMcp]).failed).toBe(1)

    const canceledEmpty = mkTool('c-can-0', 'aries_orch', 'unknown', 'canceled', '', {
      orch: {
        actions: ['delegate'],
        primaryAction: 'delegate',
        docked: true,
        isEvidence: true,
        isSettle: false,
        isError: false,
        peer: false,
      },
    })
    const canceledWithWorkers = mkTool('c-can-1', 'aries_orch', 'unknown', 'canceled', '', {
      orch: {
        actions: ['wait'],
        primaryAction: 'wait',
        docked: true,
        isEvidence: true,
        isSettle: false,
        isError: false,
        peer: false,
        workersCount: 1,
      },
    })
    expect(isDockedSubagentToolItem(canceledEmpty)).toBe(false)
    expect(isDockedSubagentToolItem(canceledWithWorkers)).toBe(true)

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

    const applySettle = mkTool('c-apply', 'Bash', 'shell', 'completed', 'aries worker apply w1', {
      orch: {
        actions: ['apply'],
        primaryAction: 'apply',
        docked: false,
        isEvidence: true,
        isSettle: true,
        isError: false,
        peer: false,
      },
    })
    expect(isCompletedOrchSettleTool(applySettle)).toBe(true)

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
    expect(isChildActive(child)).toBe(true)
  })

  it('emits settled subagents rows from turnSubagents snapshot, honors leadingTurnKey, and invalidates turnFoldCache', () => {
    const page = pageOf({
      epoch: 'ep1',
      hasOlder: true,
      leadingTurnKey: 'u:m0',
      entries: [
        {
          seqStart: 10,
          seqEnd: 10,
          item: { type: 'assistant_message', text: 'First turn tail reply.', at: '2026-12-28T08:01:00Z' },
        },
        {
          seqStart: 11,
          seqEnd: 11,
          item: { type: 'user_message', text: 'second turn', at: '2026-12-28T08:02:00Z' },
        },
        {
          seqStart: 12,
          seqEnd: 12,
          item: {
            type: 'tool_call',
            callId: 'c-d',
            name: 'aries_orch',
            status: 'completed',
            detail: {
              type: 'unknown',
              orch: {
                actions: ['delegate'],
                primaryAction: 'delegate',
                docked: true,
                isEvidence: true,
                isSettle: false,
                isError: false,
                peer: false,
              },
            },
          },
        },
        {
          seqStart: 13,
          seqEnd: 13,
          item: { type: 'assistant_message', text: 'Applied.', at: '2026-12-28T08:03:00Z' },
        },
      ],
    })

    const e0 = mkEntry('w:w0', { childId: 'w0', seq: 1, title: 'Earlier worker' })
    const e1 = mkEntry('n:s1', { kind: 'native', childId: 's1', seq: 2, origin: 'native', title: 'Explore' })
    const snapV1 = mkSnapshot({
      revision: 1,
      turns: {
        'u:m0': mkGroup('u:m0', [e0], { startSeq: 1, endSeq: 10 }),
        's:ep1:11': mkGroup('s:ep1:11', [e1], { startSeq: 11, endSeq: 13, hasRunningTool: true }),
      },
    })

    const foldedV1 = foldAs(page.items, false, {}, 'quiet', {
      dockedSubagents: true,
      turnSubagents: snapV1,
      leadingTurnKey: page.leadingTurnKey,
      turnDuration: 'top-left',
    })
    const subRowsV1 = foldedV1.filter((r) => r.kind === 'subagents')
    expect(subRowsV1).toEqual([{ kind: 'subagents', id: 'sub:u:m0', turnKey: 'u:m0', entries: [e0], open: false }])
    const replyRow = foldedV1.find((r) => r.kind === 'item' && r.index === 3)
    expect(replyRow?.kind === 'item' && replyRow.turnEnd).toBe(true)
    expect(workTally(page.items, 1, 3, true)[0].calls).toBe(0)

    const e1Deleted = mkEntry('u:n:1:s1', { kind: 'native', origin: 'native', title: 'Explore', clickable: false })
    const snapV2 = mkSnapshot({
      revision: 2,
      turns: {
        'u:m0': mkGroup('u:m0', [e0], { startSeq: 1, endSeq: 10 }),
        's:ep1:11': mkGroup('s:ep1:11', [e1Deleted], { startSeq: 11, endSeq: 13, hasRunningTool: false }),
      },
    })
    const foldedV2 = foldAs(page.items, false, { 'sub:s:ep1:11': true }, 'quiet', {
      dockedSubagents: true,
      turnSubagents: snapV2,
      leadingTurnKey: page.leadingTurnKey,
    })
    expect(foldedV2.filter((r) => r.kind === 'subagents')).toEqual([
      { kind: 'subagents', id: 'sub:u:m0', turnKey: 'u:m0', entries: [e0], open: false },
      { kind: 'subagents', id: 'sub:s:ep1:11', turnKey: 's:ep1:11', entries: [e1Deleted], open: true },
    ])

    const suppressedLast = foldAs(page.items, false, {}, 'quiet', {
      dockedSubagents: true,
      liveSubagents: true,
      turnSubagents: snapV2,
      leadingTurnKey: page.leadingTurnKey,
    })
    expect(
      suppressedLast.filter((r) => r.kind === 'subagents').map((r) => (r.kind === 'subagents' ? r.turnKey : '')),
    ).toEqual(['u:m0'])
  })

  it('recomputes consistent hydrated counts when live.active is only partially hydrated', () => {
    const wRun = mkAgent('w-run', {
      provider: 'codex',
      status: 'running',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised' },
    })
    const wDone = mkAgent('w-done', {
      provider: 'codex',
      status: 'idle',
      lineage: { parentAgentId: 'p1', role: 'worker', visibility: 'supervised', outcome: 'completed' },
    })
    const live = mkLive({
      phase: 'active',
      crownMode: 'fanout',
      runningCount: 1,
      waitingCount: 0,
      doneInActiveCount: 5,
      totalActiveCount: 6,
      active: [
        mkEntry('w:w-run', { childId: 'w-run', seq: 1, status: 'running' }),
        mkEntry('w:w-done', { childId: 'w-done', seq: 2, status: 'completed' }),
        mkEntry('w:w-missing-1', { childId: 'w-missing-1', seq: 3, status: 'completed' }),
        mkEntry('w:w-missing-2', { childId: 'w-missing-2', seq: 4, status: 'completed' }),
      ],
    })
    const partial = hydrateLiveSubagentDock(live, 'p1', 'claude', [wRun, wDone], [])
    expect(partial.totalActiveCount).toBe(2)
    expect(partial.runningCount).toBe(1)
    expect(partial.waitingCount).toBe(0)
    expect(partial.doneInActiveCount).toBe(1)
    expect(partial.crownMode).toBe('group')

    const waitingBanner = hydrateLiveSubagentDock(
      mkLive({
        phase: 'active',
        crownMode: 'group',
        waitingOnWorkers: true,
        runningCount: 2,
        waitingCount: 0,
        doneInActiveCount: 0,
        totalActiveCount: 2,
        active: [mkEntry('w:w-unloaded', { childId: 'w-unloaded', seq: 1, status: 'running' })],
      }),
      'p1',
      'claude',
      [],
      [],
    )
    expect(waitingBanner.totalActiveCount).toBe(0)
    expect(waitingBanner.runningCount).toBe(2)
    expect(waitingBanner.waitingOnWorkers).toBe(true)
    expect(waitingBanner.crownMode).toBe('group')
  })
})
