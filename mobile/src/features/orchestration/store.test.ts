import { describe, expect, it } from 'vitest'
import { globalAttentionCount, globalAttentionSummary } from '@aries/core/attention'
import type { Agent, Provider } from '@aries/core/model'
import {
  buildForwardAttachments,
  defaultOtherProvider,
  formatBytes,
  formatOrchStats,
  parseDeliveryHeadline,
  parseRoutePreview,
  planWorkerSpawns,
  resolveSelectiveApplyPaths,
} from './helpers'

const makeAgent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1',
  workspaceId: 'w1',
  title: 'Main task',
  provider: 'claude',
  cwd: '/workspace',
  modes: [],
  createdAt: '2026-12-04T00:00:00Z',
  updatedAt: '2026-12-04T00:00:00Z',
  status: 'idle',
  requiresAttention: false,
  archived: false,
  pinned: false,
  pending: [],
  lastUserMessageAt: '',
  ...over,
})

const makeProvider = (id: string, family: string, signedIn = true, enabled = true): Provider => ({
  id,
  family,
  label: id.toUpperCase(),
  status: enabled ? 'ready' : 'unavailable',
  enabled,
  signedIn,
  models: [{ id: `${id}-default`, label: `${id} default`, description: '', isDefault: true, thinking: [] }],
  modes: [],
})

describe('mobile orchestration attention integration', () => {
  it('reuses shared globalAttentionSummary across decisions, problems, ready workers, and done chats', () => {
    const parent = makeAgent({
      id: 'root',
      consecutiveWorkerFailures: 3,
      updatedAt: '2026-12-04T02:00:00Z',
    })
    const workerPending = makeAgent({
      id: 'w1',
      parentId: 'root',
      status: 'running',
      lineage: { parentAgentId: 'root', visibility: 'supervised', role: 'worker', isolation: 'worktree' },
      pending: [{ id: 'p1', kind: 'tool', title: 'Bash', description: 'npm test', actions: [] }],
    })
    const workerIsoReady = makeAgent({
      id: 'w2',
      parentId: 'root',
      status: 'idle',
      updatedAt: '2026-12-04T01:30:00Z',
      lineage: {
        parentAgentId: 'root',
        visibility: 'supervised',
        role: 'worker',
        isolation: 'isolated-dir',
        runDir: '/boards/root/runs/w2',
        artifacts: [{ relativePath: 'brief.md', sizeBytes: 420, modifiedAt: '2026-12-04T01:30:00Z' }],
      },
    })
    const workerUnreadReview = makeAgent({
      id: 'w3',
      parentId: 'root',
      status: 'idle',
      requiresAttention: true,
      attentionReason: 'finished',
      updatedAt: '2026-12-04T01:45:00Z',
      lineage: {
        parentAgentId: 'root',
        visibility: 'supervised',
        role: 'worker',
        isolation: 'shared-readonly',
        notifyParent: false,
      },
    })
    const doneChat = makeAgent({
      id: 'chat-2',
      status: 'idle',
      requiresAttention: true,
      attentionReason: 'finished',
    })

    const agents = { root: parent, w1: workerPending, w2: workerIsoReady, w3: workerUnreadReview, 'chat-2': doneChat }
    const summary = globalAttentionSummary(agents)
    expect(summary.decisions).toHaveLength(1)
    expect(summary.decisions[0].agent.id).toBe('w1')
    expect(summary.decisions[0].parent?.id).toBe('root')
    expect(summary.problems.map((a) => a.id)).toEqual(['root'])
    expect(summary.readyWorkers.map((a) => a.id)).toEqual(['w3', 'w2'])
    expect(summary.doneConversations.map((a) => a.id)).toEqual(['chat-2'])
    expect(globalAttentionCount(agents)).toBe(5)
  })
})

describe('mobile route preview & worker spawn payload helpers', () => {
  const providers: Provider[] = [
    makeProvider('claude', 'claude', true),
    makeProvider('codex', 'codex', true),
    makeProvider('custom-alt', 'grok', false),
  ]

  it('picks a signed-in alternative provider dynamically without hardcoded vendors', () => {
    expect(defaultOtherProvider(providers, 'claude')).toEqual({ provider: 'codex', model: 'codex-default' })
    expect(defaultOtherProvider(providers, 'codex')).toEqual({ provider: 'claude', model: 'claude-default' })
  })

  it('parses Meta-Router route previews including candidates, quota, and fallback flag', () => {
    const parsed = parseRoutePreview({
      provider: 'codex',
      family: 'codex',
      label: 'Codex',
      model: 'gpt-5.4',
      reason: 'different_family · highest remaining quota (76%)',
      usedFallback: true,
      candidates: [
        {
          provider: 'codex',
          family: 'codex',
          label: 'Codex',
          model: 'gpt-5.4',
          signedIn: true,
          remainingQuotaPct: 76,
          eligible: true,
        },
        {
          provider: 'claude',
          family: 'claude',
          label: 'Claude',
          signedIn: true,
          eligible: false,
          excludedReason: 'same family as caller',
        },
      ],
    })
    expect(parsed).toMatchObject({
      provider: 'codex',
      model: 'gpt-5.4',
      usedFallback: true,
      reason: 'different_family · highest remaining quota (76%)',
    })
    expect(parsed?.candidates).toHaveLength(2)
    expect(parsed?.candidates[0].remainingQuotaPct).toBe(76)
    expect(parseRoutePreview({})).toBeNull()
  })

  it('builds explicit single, multi-target fan-out, reviewer, and Meta-Router auto-route spawn payloads', () => {
    const parent = makeAgent({ id: 'root-9', provider: 'claude' })

    const autoRouted = planWorkerSpawns({
      parent,
      prompt: 'Cross-check these numbers',
      isolation: 'readonly',
      notifyParent: false,
      context: {
        mode: 'attach',
        attachments: [{ kind: 'message', text: 'Draft reply', label: 'Claude' }],
      },
      route: { strategy: 'different_family', preferQuota: true },
      providers,
    })
    expect(autoRouted).toEqual([
      {
        parentAgentId: 'root-9',
        route: { strategy: 'different_family', preferQuota: true },
        role: 'worker',
        isolation: 'shared-readonly',
        notifyParent: false,
        label: 'Cross-check these numbers',
        prompt: 'Cross-check these numbers',
        context: {
          mode: 'attach',
          attachments: [{ kind: 'message', text: 'Draft reply', label: 'Claude' }],
        },
      },
    ])

    const fanout = planWorkerSpawns({
      parent,
      prompt: 'Write competing drafts',
      label: 'Draft',
      isolation: 'isolated',
      notifyParent: true,
      context: { mode: 'brief' },
      targets: [{ provider: 'codex', model: 'codex-default', modeId: 'auto' }, { provider: 'custom-alt' }],
      providers,
      groupIdSeed: 'm4seed',
    })
    expect(fanout).toHaveLength(2)
    expect(fanout[0]).toMatchObject({
      parentAgentId: 'root-9',
      to: 'codex:codex-default',
      isolation: 'isolated',
      modeId: 'auto',
      wakeGroupId: 'grp-m4seed',
      notifyParent: true,
      label: 'Draft · CODEX',
    })
    expect(fanout[1]).toMatchObject({
      to: 'custom-alt',
      wakeGroupId: 'grp-m4seed',
      label: 'Draft · CUSTOM-ALT',
    })

    const reviewer = planWorkerSpawns({
      parent,
      prompt: 'Review uncommitted diff',
      role: 'reviewer',
      isolation: 'isolated',
      notifyParent: false,
      context: { mode: 'diff', includeDiff: true },
      targets: [{ provider: 'codex' }],
      providers,
    })
    expect(reviewer[0].isolation).toBe('shared-readonly')
    expect(reviewer[0].context).toEqual({ mode: 'diff', includeDiff: true })
  })
})

describe('mobile selective apply, forward attachments, and formatting helpers', () => {
  it('resolves explicit selected paths in displayed order without leaking unselected or duplicate entries', () => {
    const displayed = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/b.ts']
    expect(resolveSelectiveApplyPaths(displayed, new Set(['src/a.ts', 'src/b.ts', 'src/c.ts']))).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
    ])
    expect(resolveSelectiveApplyPaths(displayed, new Set(['src/c.ts', 'src/a.ts']))).toEqual(['src/a.ts', 'src/c.ts'])
    expect(resolveSelectiveApplyPaths(displayed, new Set())).toEqual([])
  })

  it('builds forward attachments from reply and up to 4 isolated-dir artifacts', () => {
    const worker = makeAgent({
      id: 'w-iso',
      provider: 'codex',
      lineage: {
        isolation: 'isolated-dir',
        runDir: '/home/boards/root/runs/w-iso/',
        label: 'Research',
        artifacts: [
          { relativePath: '1.md', sizeBytes: 10, modifiedAt: '' },
          { relativePath: '2.md', sizeBytes: 10, modifiedAt: '' },
          { relativePath: '3.md', sizeBytes: 10, modifiedAt: '' },
          { relativePath: '4.md', sizeBytes: 10, modifiedAt: '' },
          { relativePath: '5.md', sizeBytes: 10, modifiedAt: '' },
        ],
      },
    })
    const atts = buildForwardAttachments(worker, 'Findings ready', 'Codex')
    expect(atts).toHaveLength(5)
    expect(atts[0]).toEqual({ kind: 'message', label: 'Codex · Research', text: 'Findings ready' })
    expect(atts[4]).toEqual({ kind: 'file', path: '/home/boards/root/runs/w-iso/4.md' })
  })

  it('parses structured delivery headlines and formats stats/bytes cleanly', () => {
    expect(parseDeliveryHeadline('Worker result: Tests (codex, completed)')).toEqual({
      kind: 'single',
      label: 'Tests',
      status: 'completed',
    })
    expect(parseDeliveryHeadline('Worker result: Audit (grok, failed)')).toEqual({
      kind: 'single',
      label: 'Audit',
      status: 'failed',
    })
    expect(parseDeliveryHeadline('Coalesced results from 3 workers')).toEqual({
      kind: 'multi',
      count: 3,
    })
    expect(formatOrchStats({ totalWorkers: 2, activeWorkers: 0, totalDurationMs: 74_000, totalCostUsd: 0.12 })).toBe(
      '1m 14s · $0.12',
    )
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
  })
})
