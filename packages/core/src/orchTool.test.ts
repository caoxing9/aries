import { describe, expect, it } from 'vitest'
import { agentOf, type Provider } from './model'
import {
  describeOrchestrationTool,
  extractOrchestrationToolWorkers,
  orchBriefOf,
  orchestrationToolActions,
  orchestrationToolWorkerId,
  type ToolOrchBrief,
} from './orchTool'
import type { Item } from './timeline'

type Tool = Extract<Item, { kind: 'tool' }>

const providers: Provider[] = [
  { id: 'codex', label: 'Codex', status: 'ready', enabled: true, models: [], modes: [] },
  { id: 'claude', label: 'Claude', status: 'ready', enabled: true, models: [], modes: [] },
]

const translate = (s: string) => s
const format = (en: string, ...args: (string | number)[]) => {
  let i = 0
  return en.replace(/\{\}/g, () => String(args[i++] ?? ''))
}

function mkTool(
  orch?: Partial<ToolOrchBrief>,
  extra: Record<string, unknown> = {},
  overrides: Partial<Tool> = {},
): Tool {
  return {
    kind: 'tool',
    callId: 'c1',
    name: 'aries_orch',
    detailType: 'unknown',
    status: 'completed',
    summary: '',
    detail: {
      type: 'unknown',
      ...(orch
        ? {
            orch: {
              actions: [],
              docked: false,
              isEvidence: false,
              isSettle: false,
              isError: false,
              peer: false,
              ...orch,
            },
          }
        : {}),
      ...extra,
    },
    ...overrides,
  }
}

describe('orchTool canonical ToolOrchBrief reader', () => {
  it('parses canonical detail.orch and deduplicates lowercase actions', () => {
    const tool = mkTool({
      actions: ['Delegate', 'wait', 'WAIT'],
      primaryAction: 'Delegate',
      docked: true,
      isEvidence: true,
      workerId: 'w-1',
      provider: 'codex',
      label: 'Code audit',
      role: 'reviewer',
      summaryHint: 'Check diffs',
      workersCount: 2,
      hasRunningWorker: true,
    })
    expect(orchBriefOf(tool)).toEqual({
      actions: ['delegate', 'wait'],
      primaryAction: 'delegate',
      docked: true,
      isEvidence: true,
      isSettle: false,
      isError: false,
      peer: false,
      workerId: 'w-1',
      provider: 'codex',
      label: 'Code audit',
      role: 'reviewer',
      summaryHint: 'Check diffs',
      workersCount: 2,
      hasRunningWorker: true,
    })
    expect(orchestrationToolActions(tool)).toEqual(['delegate', 'wait'])
    expect(orchestrationToolWorkerId(tool)).toBe('w-1')

    const plain = mkTool(undefined, { input: { action: 'delegate', workerId: 'w-raw' } })
    expect(orchBriefOf(plain)).toBeUndefined()
    expect(orchestrationToolActions(plain)).toEqual([])
    expect(orchestrationToolWorkerId(plain)).toBeUndefined()
  })

  it('extracts orchWorkers only when tool succeeded and brief allows evidence', () => {
    const valid = mkTool(
      { actions: ['wait'], primaryAction: 'wait', docked: true, isEvidence: true },
      {
        orchWorkers: [
          {
            workerId: 'w-1',
            label: 'Audit',
            provider: 'codex',
            phase: 'completed',
            status: 'idle',
            diffStat: { additions: 4, deletions: 1, files: ['a.ts'] },
            hasOutcome: true,
          },
          { workerId: 'w-2', phase: 'waiting_human', status: 'waiting', hasOutcome: false },
          { workerId: 'w-3', phase: 'running', status: 'running', hasOutcome: false },
        ],
      },
    )
    expect(extractOrchestrationToolWorkers(valid)).toEqual([
      {
        workerId: 'w-1',
        label: 'Audit',
        provider: 'codex',
        model: undefined,
        role: undefined,
        status: 'completed',
        phase: 'completed',
        group: undefined,
        isolation: undefined,
        diffStat: { additions: 4, deletions: 1, files: ['a.ts'] },
        error: undefined,
        sourceAction: 'wait',
        hasOutcome: true,
      },
      {
        workerId: 'w-2',
        label: undefined,
        provider: undefined,
        model: undefined,
        role: undefined,
        status: 'waiting',
        phase: 'waiting_human',
        group: undefined,
        isolation: undefined,
        diffStat: undefined,
        error: undefined,
        sourceAction: 'wait',
        hasOutcome: false,
      },
      {
        workerId: 'w-3',
        label: undefined,
        provider: undefined,
        model: undefined,
        role: undefined,
        status: 'running',
        phase: 'running',
        group: undefined,
        isolation: undefined,
        diffStat: undefined,
        error: undefined,
        sourceAction: 'wait',
        hasOutcome: false,
      },
    ])

    const workersPayload = { orchWorkers: [{ workerId: 'w-1', phase: 'completed', hasOutcome: true }] }
    expect(
      extractOrchestrationToolWorkers(
        mkTool({ actions: ['wait'], isEvidence: true }, workersPayload, { status: 'failed' }),
      ),
    ).toEqual([])
    expect(
      extractOrchestrationToolWorkers(mkTool({ actions: ['wait'], isEvidence: true, isError: true }, workersPayload)),
    ).toEqual([])
    expect(
      extractOrchestrationToolWorkers(mkTool({ actions: ['send'], isEvidence: true, peer: true }, workersPayload)),
    ).toEqual([])
    expect(extractOrchestrationToolWorkers(mkTool({ actions: ['status'], isEvidence: false }, workersPayload))).toEqual(
      [],
    )
  })

  it('formats labels and summaries across all canonical orchestration actions', () => {
    const worker = agentOf({
      id: 'w-7',
      provider: 'claude',
      title: 'Fallback Title',
      cwd: '/repo',
      lineage: { label: 'Live Worker Label' },
    })!

    expect(
      describeOrchestrationTool(
        mkTool({
          actions: ['delegate'],
          primaryAction: 'delegate',
          docked: true,
          isEvidence: true,
          provider: 'codex',
          label: 'Audit',
          summaryHint: 'Inspect auth',
          workerId: 'w-1',
        }),
        providers,
        undefined,
        translate,
        format,
      ),
    ).toEqual({
      action: 'delegate',
      label: 'Delegating to Codex',
      summary: 'Audit',
      providerId: 'codex',
      workerId: 'w-1',
    })

    expect(
      describeOrchestrationTool(
        mkTool({ actions: ['spawn'], primaryAction: 'spawn', docked: true, isEvidence: true, role: 'reviewer' }),
        providers,
        undefined,
        translate,
        format,
      ),
    ).toEqual({
      action: 'spawn',
      label: 'Orchestration',
      summary: 'reviewer',
      providerId: undefined,
      workerId: undefined,
    })

    expect(
      describeOrchestrationTool(
        mkTool({ actions: ['wait'], primaryAction: 'wait', docked: true, isEvidence: true, workersCount: 3 }),
        providers,
        undefined,
        translate,
        format,
      ),
    ).toEqual({
      action: 'wait',
      label: 'Waiting for sub-agents',
      summary: '3 workers',
      providerId: undefined,
      workerId: undefined,
    })

    expect(
      describeOrchestrationTool(
        mkTool({ actions: ['status'], primaryAction: 'status', workersCount: 1, hasRunningWorker: true }),
        providers,
        undefined,
        translate,
        format,
      ),
    ).toEqual({
      action: 'status',
      label: 'Waiting for sub-agents',
      summary: '1 worker',
      providerId: undefined,
      workerId: undefined,
    })

    expect(
      describeOrchestrationTool(
        mkTool({ actions: ['list'], primaryAction: 'list', workersCount: 2 }),
        providers,
        undefined,
        translate,
        format,
      ),
    ).toEqual({
      action: 'list',
      label: 'Orchestration',
      summary: '2 workers',
      providerId: undefined,
      workerId: undefined,
    })

    expect(
      describeOrchestrationTool(
        mkTool({
          actions: ['send'],
          primaryAction: 'send',
          docked: true,
          isEvidence: true,
          workerId: 'w-7',
          summaryHint: 'Please re-run tests',
        }),
        providers,
        worker,
        translate,
        format,
      ),
    ).toEqual({
      action: 'send',
      label: 'Sent to Live Worker Label',
      summary: 'Please re-run tests',
      providerId: 'claude',
      workerId: 'w-7',
    })

    expect(
      describeOrchestrationTool(
        mkTool({
          actions: ['apply'],
          primaryAction: 'apply',
          isEvidence: true,
          isSettle: true,
          workerId: 'w-2',
          summaryHint: 'src/index.ts',
        }),
        providers,
        undefined,
        translate,
        format,
      ),
    ).toEqual({
      action: 'apply',
      label: 'Apply changes',
      summary: 'src/index.ts',
      providerId: undefined,
      workerId: 'w-2',
    })

    expect(
      describeOrchestrationTool(
        mkTool({ actions: ['diff'], primaryAction: 'diff', label: 'Fixer', workerId: 'w-2' }),
        providers,
        undefined,
        translate,
        format,
      ),
    ).toEqual({
      action: 'diff',
      label: 'Preview diff',
      summary: 'Fixer',
      providerId: undefined,
      workerId: 'w-2',
    })

    expect(
      describeOrchestrationTool(
        mkTool({ actions: ['read'], primaryAction: 'read', isEvidence: true, label: 'Fixer' }),
        providers,
        undefined,
        translate,
        format,
      ),
    ).toEqual({
      action: 'read',
      label: 'Inspect',
      summary: 'Fixer',
      providerId: undefined,
      workerId: undefined,
    })

    expect(
      describeOrchestrationTool(
        mkTool({ actions: ['artifacts'], primaryAction: 'artifacts', summaryHint: 'report.md', label: 'Fixer' }),
        providers,
        undefined,
        translate,
        format,
      ),
    ).toEqual({
      action: 'artifacts',
      label: 'Artifacts',
      summary: 'report.md',
      providerId: undefined,
      workerId: undefined,
    })

    expect(
      describeOrchestrationTool(
        mkTool({ actions: ['cancel'], primaryAction: 'cancel', label: 'Slow job' }),
        providers,
        undefined,
        translate,
        format,
      ),
    ).toEqual({
      action: 'cancel',
      label: 'Stop sub-agent',
      summary: 'Slow job',
      providerId: undefined,
      workerId: undefined,
    })

    expect(
      describeOrchestrationTool(
        mkTool({ actions: ['cleanup'], primaryAction: 'cleanup', isSettle: true, label: 'Old wt' }),
        providers,
        undefined,
        translate,
        format,
      ),
    ).toEqual({
      action: 'cleanup',
      label: 'Clean up settled',
      summary: 'Old wt',
      providerId: undefined,
      workerId: undefined,
    })

    expect(
      describeOrchestrationTool(
        mkTool({ actions: ['board_publish'], primaryAction: 'board_publish', summaryHint: 'Design notes' }),
        providers,
        undefined,
        translate,
        format,
      ),
    ).toEqual({
      action: 'board_publish',
      label: 'Shared notes',
      summary: 'Design notes',
      providerId: undefined,
      workerId: undefined,
    })

    for (const subAction of ['subagents', 'subagents_list', 'subagents_delete'] as const) {
      expect(
        describeOrchestrationTool(
          mkTool({ actions: [subAction], primaryAction: subAction }),
          providers,
          undefined,
          translate,
          format,
        ),
      ).toEqual({
        action: subAction,
        label: 'Orchestration',
        summary: '',
        providerId: undefined,
        workerId: undefined,
      })
    }

    expect(
      describeOrchestrationTool(
        mkTool({ actions: ['targets'], primaryAction: 'targets', provider: 'codex' }),
        providers,
        undefined,
        translate,
        format,
      ),
    ).toEqual({
      action: 'targets',
      label: 'Orchestration',
      summary: 'Codex',
      providerId: 'codex',
      workerId: undefined,
    })
  })
})
