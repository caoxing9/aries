import { describe, expect, it } from 'vitest'
import type { Row } from '@aries/core/fold'
import { splitModelMentions } from '@aries/core/mentions'
import type { Agent, Provider } from '@aries/core/model'
import type { Item } from '@aries/core/timeline'
import { HtmlPreviewPool } from './Cards'
import { describeOrchestrationTool, orchestrationToolWorkerId } from '@aries/core/orchTool'
import {
  areRowPropsEqual,
  createStickScheduler,
  isRowBeforeSplit,
  resolveAgentIdByTitle,
  sentModelChipView,
  shouldDetachStick,
} from './Timeline'

const userItem = (text: string): Item => ({ kind: 'user', text })
const assistantItem = (text: string): Item => ({ kind: 'assistant', text })

function baseProps(row: Row, items: Item[]) {
  return {
    row,
    items,
    agentId: 'a1',
    running: true,
    cwd: '/repo',
    readOnly: false,
    turnDuration: 'bottom-left' as const,
    inlineLive: false,
    isLast: false,
    turnLive: false,
  }
}

describe('Timeline areRowPropsEqual', () => {
  it('skips re-rendering historical item rows when streaming updates the tail', () => {
    const u0 = userItem('first')
    const a1 = assistantItem('settled answer')
    const u2 = userItem('second')
    const a3v1 = assistantItem('streaming')
    const a3v2 = assistantItem('streaming more tokens')
    const items1 = [u0, a1, u2, a3v1]
    const items2 = [u0, a1, u2, a3v2]

    const historicalRow: Row = { kind: 'item', index: 1, grouped: false, turnEnd: true }
    expect(areRowPropsEqual(baseProps(historicalRow, items1), baseProps(historicalRow, items2))).toBe(true)

    const streamingRow: Row = { kind: 'item', index: 3, grouped: false, turnEnd: true }
    expect(
      areRowPropsEqual(
        { ...baseProps(streamingRow, items1), isLast: true, turnLive: true },
        { ...baseProps(streamingRow, items2), isLast: true, turnLive: true },
      ),
    ).toBe(false)
  })

  it('re-renders inlineLive rows and when turnLive or running flips on the tail', () => {
    const u0 = userItem('hi')
    const a1 = assistantItem('hello')
    const items = [u0, a1]
    const row: Row = { kind: 'item', index: 1, grouped: false, turnEnd: true }

    expect(
      areRowPropsEqual(
        { ...baseProps(row, items), isLast: true, inlineLive: true },
        { ...baseProps(row, items), isLast: true, inlineLive: true },
      ),
    ).toBe(false)

    expect(
      areRowPropsEqual(
        { ...baseProps(row, items), isLast: true, running: true, turnLive: true },
        { ...baseProps(row, items), isLast: true, running: false, turnLive: false },
      ),
    ).toBe(false)
  })

  it('skips re-rendering made/artifacts/changes rows when their turn slice is unchanged', () => {
    const u0 = userItem('make a file')
    const a1 = assistantItem('done')
    const u2 = userItem('follow up')
    const a3v1 = assistantItem('working')
    const a3v2 = assistantItem('working...')
    const items1 = [u0, a1, u2, a3v1]
    const items2 = [u0, a1, u2, a3v2]

    for (const kind of ['made', 'artifacts', 'changes'] as const) {
      const row: Row = { kind, start: 0, end: 2, id: 't0' }
      expect(areRowPropsEqual(baseProps(row, items1), baseProps(row, items2))).toBe(true)
      const mutated = [u0, assistantItem('changed'), u2, a3v2]
      expect(areRowPropsEqual(baseProps(row, items1), baseProps(row, mutated))).toBe(false)
    }

    const subEntry = {
      key: 'n:s1',
      kind: 'native' as const,
      childId: 's1',
      seq: 1,
      status: 'completed' as const,
      origin: 'native' as const,
      title: 'Explore',
      provider: 'claude',
      clickable: true,
      firstSeenOrder: 1,
    }
    const subRow: Row = {
      kind: 'subagents',
      id: 'sub:u:m0',
      turnKey: 'u:m0',
      entries: [subEntry],
      open: false,
    }
    expect(areRowPropsEqual(baseProps(subRow, items1), baseProps(subRow, items2))).toBe(true)
    expect(
      areRowPropsEqual(baseProps(subRow, items1), baseProps({ ...subRow, entries: [{ ...subEntry }] }, items2)),
    ).toBe(true)
    expect(areRowPropsEqual(baseProps(subRow, items1), baseProps({ ...subRow, open: true }, items1))).toBe(false)
    expect(
      areRowPropsEqual(
        baseProps(subRow, items1),
        baseProps({ ...subRow, entries: [{ ...subEntry, clickable: false }] }, items1),
      ),
    ).toBe(false)
  })
})

describe('Timeline createStickScheduler', () => {
  it('coalesces multiple streaming updates into a single frame and cancels cleanly', () => {
    const frames = new Map<number, () => void>()
    let nextId = 1
    let runs = 0
    const scheduler = createStickScheduler(
      (cb) => {
        const id = nextId++
        frames.set(id, cb)
        return id
      },
      (id) => {
        frames.delete(id)
      },
    )

    scheduler.schedule(() => {
      runs++
    })
    scheduler.schedule(() => {
      runs++
    })
    expect(frames.size).toBe(1)
    expect(scheduler.isPending()).toBe(true)

    const [first] = [...frames.values()]
    frames.clear()
    first()
    expect(runs).toBe(1)
    expect(scheduler.isPending()).toBe(false)

    scheduler.schedule(() => {
      runs++
    })
    expect(scheduler.isPending()).toBe(true)
    scheduler.cancel()
    expect(scheduler.isPending()).toBe(false)
    expect(frames.size).toBe(0)
    expect(runs).toBe(1)
  })

  it('keeps stick attached when a pending frame races a non-upward scroll event, but detaches on upward scroll', () => {
    expect(shouldDetachStick(120, true, 500, 500)).toBe(false)
    expect(shouldDetachStick(120, true, 520, 500)).toBe(false)
    expect(shouldDetachStick(120, true, 499, 500)).toBe(true)
    expect(shouldDetachStick(120, false, 500, 500)).toBe(true)
    expect(shouldDetachStick(10, true, 400, 500)).toBe(false)
  })
})

describe('Timeline settled prefix and title lookup helpers', () => {
  it('identifies rows strictly before the active tail turn split', () => {
    expect(isRowBeforeSplit({ kind: 'item', index: 0, grouped: false, turnEnd: false }, 4)).toBe(true)
    expect(isRowBeforeSplit({ kind: 'item', index: 4, grouped: false, turnEnd: false }, 4)).toBe(false)
    expect(
      isRowBeforeSplit(
        {
          kind: 'item',
          index: 3,
          grouped: false,
          turnEnd: true,
          turnMeta: { id: 't0', start: 0, body: 1, end: 4, live: false, steps: 0, hasWork: false },
        },
        4,
      ),
    ).toBe(true)
    expect(isRowBeforeSplit({ kind: 'made', start: 0, end: 4, id: 'm0' }, 4)).toBe(true)
    expect(isRowBeforeSplit({ kind: 'made', start: 4, end: 6, id: 'm1' }, 4)).toBe(false)
    expect(
      isRowBeforeSplit(
        {
          kind: 'subagents',
          id: 'sub:u:m0',
          turnKey: 'u:m0',
          entries: [],
          open: false,
        },
        4,
      ),
    ).toBe(false)
    expect(isRowBeforeSplit({ kind: 'live' }, 4)).toBe(false)
  })

  it('resolves the most recently updated agent by title using WeakMap index', () => {
    const mk = (id: string, title: string, updatedAt: string): Agent => ({
      id,
      provider: 'claude',
      cwd: '/repo',
      title,
      status: 'idle',
      archived: false,
      pinned: false,
      requiresAttention: false,
      createdAt: updatedAt,
      updatedAt,
      lastUserMessageAt: updatedAt,
      modes: [],
      pending: [],
    })
    const agents: Record<string, Agent> = {
      a1: mk('a1', 'Build Fix', '2026-01-01T00:00:00Z'),
      a2: mk('a2', 'Build Fix', '2026-01-02T00:00:00Z'),
      a3: mk('a3', 'Other', '2026-01-03T00:00:00Z'),
    }
    expect(resolveAgentIdByTitle(agents, 'Build Fix')).toBe('a2')
    expect(resolveAgentIdByTitle(agents, 'Other')).toBe('a3')
    expect(resolveAgentIdByTitle(agents, 'Missing')).toBeUndefined()
  })

  it('renders non-leading @role chips with role.icon and @name while keeping explicit provider+model tooltip', () => {
    const reviewer = {
      id: 'r-1',
      name: 'reviewer',
      provider: 'codex',
      icon: '🔍',
      model: 'o4-mini',
    }
    const guard = {
      id: 'r-2',
      name: 'guard',
      provider: 'codex',
      icon: '🛡️',
    }
    const providers: Provider[] = [
      {
        id: 'codex',
        family: 'codex',
        label: 'Codex',
        status: 'ready',
        enabled: true,
        models: [
          { id: 'gpt-5.4', label: 'GPT-5.4', description: '', isDefault: true, thinking: [] },
          { id: 'o4-mini', label: 'o4-mini', description: '', isDefault: false, thinking: [] },
        ],
        modes: [],
        roles: [reviewer, guard],
      },
    ]

    const parts = splitModelMentions('先改限流，顺便让 @reviewer 和 @guard 看看 @codex:gpt-5.4', providers)
    const mentions = parts.filter(
      (part): part is Extract<(typeof parts)[number], { mention: unknown }> => 'mention' in part,
    )
    expect(mentions).toHaveLength(3)

    expect(sentModelChipView(mentions[0].mention, providers)).toEqual({
      roleIcon: '🔍',
      providerId: 'codex',
      primary: '@reviewer',
      secondary: undefined,
      title: 'Codex · o4-mini',
    })
    expect(sentModelChipView(mentions[1].mention, providers)).toEqual({
      roleIcon: '🛡️',
      providerId: 'codex',
      primary: '@guard',
      secondary: undefined,
      title: 'Codex · GPT-5.4',
    })
    expect(sentModelChipView(mentions[2].mention, providers)).toEqual({
      roleIcon: undefined,
      providerId: 'codex',
      primary: 'Codex',
      secondary: 'GPT-5.4',
      title: 'Codex · GPT-5.4',
    })
  })
})

describe('HtmlPreviewPool', () => {
  it('retains recently visible HTML previews up to the bounded LRU cap and evicts oldest non-visible cards', () => {
    const pool = new HtmlPreviewPool(3)
    const evicted: number[] = []
    const ids = [pool.acquire(), pool.acquire(), pool.acquire(), pool.acquire()]

    for (const id of ids.slice(0, 3)) {
      expect(pool.setVisible(id, true, () => evicted.push(id))).toBe(true)
      expect(pool.setVisible(id, false, () => evicted.push(id))).toBe(true)
    }
    expect(pool.size()).toBe(3)
    expect(evicted).toEqual([])

    expect(pool.setVisible(ids[0], true, () => evicted.push(ids[0]))).toBe(true)
    expect(pool.setVisible(ids[3], true, () => evicted.push(ids[3]))).toBe(true)
    expect(evicted).toEqual([ids[1]])
    expect(pool.size()).toBe(3)

    pool.release(ids[0])
    expect(pool.size()).toBe(2)
  })
})

describe('describeOrchestrationTool', () => {
  const providers: Provider[] = [
    { id: 'codex', label: 'Codex', status: 'ready', enabled: true, models: [], modes: [] },
    { id: 'claude', label: 'Claude', status: 'ready', enabled: true, models: [], modes: [] },
  ]
  const translate = (s: string) => s
  const format = (en: string, ...args: (string | number)[]) => {
    let i = 0
    return en.replace(/\{\}/g, () => String(args[i++] ?? ''))
  }

  it('reads canonical detail.orch for delegate, wait, status, apply, and multi-action calls', () => {
    const delegateTool: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c1',
      name: 'mcp__aries_orch__aries_orch',
      detailType: 'unknown',
      status: 'completed',
      summary: '',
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
          workerId: 'w-101',
          provider: 'codex',
          label: 'Codex Review',
          summaryHint: 'Check diff',
        },
      },
    }
    expect(orchestrationToolWorkerId(delegateTool)).toBe('w-101')
    expect(describeOrchestrationTool(delegateTool, providers, undefined, translate, format)).toEqual({
      action: 'delegate',
      label: 'Delegating to Codex',
      summary: 'Codex Review',
      providerId: 'codex',
      workerId: 'w-101',
    })

    const waitTool: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c2',
      name: 'aries_orch',
      detailType: 'unknown',
      status: 'running',
      summary: '',
      detail: {
        type: 'unknown',
        orch: {
          actions: ['wait'],
          primaryAction: 'wait',
          docked: true,
          isEvidence: true,
          isSettle: false,
          isError: false,
          peer: false,
          workersCount: 1,
          hasRunningWorker: true,
        },
      },
    }
    expect(describeOrchestrationTool(waitTool, providers, undefined, translate, format)).toEqual({
      action: 'wait',
      label: 'Waiting for sub-agents',
      summary: '1 worker',
      providerId: undefined,
      workerId: undefined,
    })

    const shellDelegate: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c3',
      name: 'Bash',
      detailType: 'shell',
      status: 'completed',
      summary: 'aries-service delegate --to codex --label "Review pass" "Audit"',
      detail: {
        type: 'shell',
        command: 'aries-service delegate --to codex --label "Review pass" "Audit"',
        orch: {
          actions: ['delegate'],
          primaryAction: 'delegate',
          docked: true,
          isEvidence: true,
          isSettle: false,
          isError: false,
          peer: false,
          provider: 'codex',
          label: 'Review pass',
        },
      },
    }
    expect(describeOrchestrationTool(shellDelegate, providers, undefined, translate, format)).toEqual({
      action: 'delegate',
      label: 'Delegating to Codex',
      summary: 'Review pass',
      providerId: 'codex',
      workerId: undefined,
    })

    const shellApply: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c4',
      name: 'Bash',
      detailType: 'shell',
      status: 'completed',
      summary: 'aries worker apply w-55',
      detail: {
        type: 'shell',
        command: 'aries worker apply w-55',
        orch: {
          actions: ['apply'],
          primaryAction: 'apply',
          docked: false,
          isEvidence: true,
          isSettle: true,
          isError: false,
          peer: false,
          workerId: 'w-55',
        },
      },
    }
    expect(orchestrationToolWorkerId(shellApply)).toBe('w-55')
    expect(describeOrchestrationTool(shellApply, providers, undefined, translate, format).label).toBe('Apply changes')

    const multiWait: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c5',
      name: 'Bash',
      detailType: 'shell',
      status: 'completed',
      summary: 'aries worker wait w1 w2',
      detail: {
        type: 'shell',
        command: 'aries worker wait w1 w2',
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
      },
    }
    expect(orchestrationToolWorkerId(multiWait)).toBeUndefined()
    expect(describeOrchestrationTool(multiWait, providers, undefined, translate, format)).toEqual({
      action: 'wait',
      label: 'Waiting for sub-agents',
      summary: '2 workers',
      providerId: undefined,
      workerId: undefined,
    })

    const peerThenWait: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c6',
      name: 'Bash',
      detailType: 'shell',
      status: 'completed',
      summary: 'aries worker send peer-1 --json "hi" && aries worker wait w1',
      detail: {
        type: 'shell',
        command: 'aries worker send peer-1 --json "hi" && aries worker wait w1',
        orch: {
          actions: ['send', 'wait'],
          primaryAction: 'wait',
          docked: true,
          isEvidence: true,
          isSettle: false,
          isError: false,
          peer: false,
          workerId: 'w1',
          provider: 'codex',
          label: 'Build',
          workersCount: 1,
        },
      },
    }
    expect(orchestrationToolWorkerId(peerThenWait)).toBe('w1')
    expect(describeOrchestrationTool(peerThenWait, providers, undefined, translate, format)).toEqual({
      action: 'wait',
      label: 'Waiting for sub-agents',
      summary: 'Build',
      providerId: 'codex',
      workerId: 'w1',
    })
  })

  it('formats diff, board, send, and quiet subagent briefs using live worker fallbacks when provided', () => {
    const diffTool: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c-diff',
      name: 'aries_orch',
      detailType: 'unknown',
      status: 'completed',
      summary: '',
      detail: {
        type: 'unknown',
        orch: {
          actions: ['diff'],
          primaryAction: 'diff',
          docked: false,
          isEvidence: false,
          isSettle: false,
          isError: false,
          peer: false,
          workerId: 'w-9',
        },
      },
    }
    expect(describeOrchestrationTool(diffTool, providers, undefined, translate, format)).toEqual({
      action: 'diff',
      label: 'Preview diff',
      summary: '',
      providerId: undefined,
      workerId: 'w-9',
    })

    const boardTool: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c-board',
      name: 'aries_orch',
      detailType: 'unknown',
      status: 'completed',
      summary: '',
      detail: {
        type: 'unknown',
        orch: {
          actions: ['board_publish'],
          primaryAction: 'board_publish',
          docked: false,
          isEvidence: false,
          isSettle: false,
          isError: false,
          peer: false,
          summaryHint: 'Architecture notes',
        },
      },
    }
    expect(describeOrchestrationTool(boardTool, providers, undefined, translate, format)).toEqual({
      action: 'board_publish',
      label: 'Shared notes',
      summary: 'Architecture notes',
      providerId: undefined,
      workerId: undefined,
    })

    const subagentsTool: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c-subagents',
      name: 'Bash',
      detailType: 'shell',
      status: 'completed',
      summary: 'aries subagent list',
      detail: {
        type: 'shell',
        orch: {
          actions: ['subagents_list'],
          primaryAction: 'subagents_list',
          docked: false,
          isEvidence: false,
          isSettle: false,
          isError: false,
          peer: false,
        },
      },
    }
    expect(describeOrchestrationTool(subagentsTool, providers, undefined, translate, format)).toEqual({
      action: 'subagents_list',
      label: 'Orchestration',
      summary: '',
      providerId: undefined,
      workerId: undefined,
    })
  })
})
