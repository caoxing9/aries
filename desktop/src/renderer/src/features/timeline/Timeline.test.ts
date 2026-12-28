import { describe, expect, it } from 'vitest'
import type { Row } from '@aries/core/fold'
import type { Agent, Provider } from '@aries/core/model'
import type { Item } from '@aries/core/timeline'
import { HtmlPreviewPool } from './Cards'
import { describeOrchestrationTool, orchestrationToolWorkerId } from '@aries/core/orchTool'
import {
  areRowPropsEqual,
  createStickScheduler,
  isRowBeforeSplit,
  resolveAgentIdByTitle,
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

    const subRow: Row = {
      kind: 'subagents',
      id: 'sub:0',
      start: 0,
      end: 2,
      deliveries: [],
      orchToolIndices: [],
      nativeToolIndices: [1],
      open: false,
    }
    expect(areRowPropsEqual(baseProps(subRow, items1), baseProps(subRow, items2))).toBe(true)
    expect(
      areRowPropsEqual(
        { ...baseProps(subRow, items1), activeChildKeys: new Set(['native:s1']) },
        { ...baseProps(subRow, items1), activeChildKeys: new Set() },
      ),
    ).toBe(false)
    expect(areRowPropsEqual(baseProps(subRow, items1), baseProps({ ...subRow, open: true }, items1))).toBe(false)
    expect(areRowPropsEqual(baseProps(subRow, items1), baseProps({ ...subRow, orchToolIndices: [0] }, items1))).toBe(
      false,
    )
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
          id: 'sub:0',
          start: 1,
          end: 4,
          deliveries: [],
          orchToolIndices: [1],
          nativeToolIndices: [2],
          open: false,
        },
        4,
      ),
    ).toBe(true)
    expect(
      isRowBeforeSplit(
        {
          kind: 'subagents',
          id: 'sub:4',
          start: 5,
          end: 7,
          deliveries: [],
          orchToolIndices: [],
          nativeToolIndices: [5],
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

  it('extracts delegate metadata and workerId even when output appends mid-turn inbox notes', () => {
    const tool: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c1',
      name: 'mcp__aries_orch__aries_orch',
      detailType: 'unknown',
      status: 'completed',
      summary: '',
      detail: {
        type: 'unknown',
        input: { action: 'delegate', to: 'codex:gpt-5.4', label: 'Codex Review', prompt: 'Check diff' },
        output:
          '{\n  "workerId": "w-101",\n  "provider": "codex",\n  "label": "Codex Review"\n}\n\nNote: 1 pending item.',
      },
    }
    expect(orchestrationToolWorkerId(tool)).toBe('w-101')
    expect(describeOrchestrationTool(tool, providers, undefined, translate, format)).toEqual({
      action: 'delegate',
      label: 'Delegating to Codex',
      summary: 'Codex Review',
      providerId: 'codex',
      workerId: 'w-101',
    })
  })

  it('formats wait, status, send, and shell orchestration calls cleanly', () => {
    const waitTool: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c2',
      name: 'aries_orch',
      detailType: 'unknown',
      status: 'running',
      summary: '',
      detail: {
        type: 'unknown',
        input: { action: 'wait' },
        output: { content: [{ type: 'text', text: '{"workers":[{"workerId":"w-1","status":"running"}]}' }] },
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
        orchActions: ['delegate'],
        orchMeta: { provider: 'codex', label: 'Review pass' },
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
        orchActions: ['apply'],
        orchMeta: { workerId: 'w-55' },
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
        orchActions: ['wait'],
        orchWorkers: [
          { workerId: 'w1', label: 'A', provider: 'codex', phase: 'completed', sourceAction: 'wait', hasOutcome: true },
          {
            workerId: 'w2',
            label: 'B',
            provider: 'claude',
            phase: 'completed',
            sourceAction: 'wait',
            hasOutcome: true,
          },
        ],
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
        output: '{"workerId":"peer-1","peer":true,"delivery":"dispatched"}\n[completed] Build (codex) · w1\n',
        orchActions: ['send', 'wait'],
        orchWorkers: [
          {
            workerId: 'w1',
            label: 'Build',
            provider: 'codex',
            phase: 'completed',
            sourceAction: 'wait',
            hasOutcome: true,
          },
        ],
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

  it('infers action and worker details for legacy Antigravity MCP calls and wrapped inputs', () => {
    const legacyDelegate: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c-legacy-del',
      name: 'MCP Tool aries_orch',
      detailType: 'shell',
      status: 'completed',
      summary: 'MCP Tool aries_orch',
      detail: {
        type: 'shell',
        command: 'MCP Tool aries_orch',
        output: JSON.stringify({
          workerId: 'w-legacy-1',
          isolation: 'worktree',
          agent: {
            id: 'w-legacy-1',
            provider: 'codex',
            lineage: { label: 'pr6-wave1a-schema-repos' },
          },
        }),
      },
    }
    expect(orchestrationToolWorkerId(legacyDelegate)).toBe('w-legacy-1')
    expect(describeOrchestrationTool(legacyDelegate, providers, undefined, translate, format)).toEqual({
      action: 'delegate',
      label: 'Delegating to Codex',
      summary: 'pr6-wave1a-schema-repos',
      providerId: 'codex',
      workerId: 'w-legacy-1',
    })

    const legacyApply: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c-legacy-apply',
      name: 'MCP Tool aries_orch',
      detailType: 'shell',
      status: 'completed',
      summary: 'MCP Tool aries_orch',
      detail: {
        type: 'shell',
        command: 'MCP Tool aries_orch',
        output: JSON.stringify({ workerId: 'w-legacy-1', applied: true, isolation: 'worktree' }),
      },
    }
    expect(describeOrchestrationTool(legacyApply, providers, undefined, translate, format)).toEqual({
      action: 'apply',
      label: 'Apply changes',
      summary: '',
      providerId: undefined,
      workerId: 'w-legacy-1',
    })

    const waitBuckets: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c-wait-buckets',
      name: 'MCP Tool aries_orch',
      detailType: 'unknown',
      status: 'completed',
      summary: '',
      detail: {
        type: 'unknown',
        input: { ServerName: 'aries_orch', ToolName: 'aries_orch', Arguments: '{"action":"wait"}' },
        output: JSON.stringify({
          completed: [{ workerId: 'w1' }],
          waitingOnHuman: [],
          stillRunning: [{ workerId: 'w2' }],
          timedOut: false,
        }),
      },
    }
    expect(describeOrchestrationTool(waitBuckets, providers, undefined, translate, format)).toEqual({
      action: 'wait',
      label: 'Waiting for sub-agents',
      summary: '2 workers',
      providerId: undefined,
      workerId: undefined,
    })

    const streamingPartial: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c-streaming',
      name: 'MCP Tool aries_orch',
      detailType: 'unknown',
      status: 'running',
      summary: '',
      detail: {
        type: 'unknown',
        input: '{"action":"wait","workerId":"w-1',
      },
    }
    expect(describeOrchestrationTool(streamingPartial, providers, undefined, translate, format)).toEqual({
      action: 'wait',
      label: 'Waiting for sub-agents',
      summary: '',
      providerId: undefined,
      workerId: undefined,
    })

    const arrayOutputBlocks: Extract<Item, { kind: 'tool' }> = {
      kind: 'tool',
      callId: 'c-arr-out',
      name: 'MCP Tool aries_orch',
      detailType: 'unknown',
      status: 'completed',
      summary: '',
      detail: {
        type: 'unknown',
        output: [{ type: 'text', text: '{"workerId":"w-9","baseSha":"abc","files":[]}' }],
      },
    }
    expect(describeOrchestrationTool(arrayOutputBlocks, providers, undefined, translate, format)).toEqual({
      action: 'diff',
      label: 'Preview diff',
      summary: '',
      providerId: undefined,
      workerId: 'w-9',
    })
  })
})
