// Pure orchestration helpers shared across mobile screens and unit tests:
// Meta-Router preview parsing, explicit/fan-out/auto-route spawn planning,
// selective diff/artifact apply paths, forward attachments, delivery headlines,
// and compact stats formatting. Zero hardcoded vendor/model names.

import type { DirectModelTarget } from '@aries/core/mentions'
import {
  type Agent,
  type AgentOrchStats,
  type BoardItem,
  type Provider,
  providerAvailable,
  type WorkerArtifact,
} from '@aries/core/model'
import type { DiffFile } from '@/features/changes/diff'

export type RouteStrategy = 'different_provider' | 'different_family' | 'any'

export interface RouteSpec {
  strategy?: RouteStrategy
  preferQuota?: boolean
  requireCapabilities?: string[]
  excludeProviders?: string[]
  fallback?: string[]
}

export interface RouteCandidatePreview {
  provider: string
  family?: string
  label: string
  model?: string
  signedIn: boolean
  remainingQuotaPct?: number
  eligible: boolean
  excludedReason?: string
}

export interface RoutePreview {
  provider: string
  family?: string
  label: string
  model?: string
  reason: string
  usedFallback: boolean
  candidates: RouteCandidatePreview[]
}

export type ContextMode = 'clean' | 'brief' | 'attach' | 'diff'

export type ContextAttachment =
  | { kind: 'message'; text: string; label?: string }
  | { kind: 'file'; path: string }
  | { kind: 'board'; itemId: string }

export interface WorkerContextSpec {
  mode: ContextMode
  attachments?: ContextAttachment[]
  includeDiff?: boolean
}

export interface DelegateTargetChoice {
  provider: string
  model?: string
  modeId?: string
}

export interface WorkerDiffPayload {
  workerId: string
  fromDirty: boolean
  files: DiffFile[]
  truncated: boolean
  totalFiles: number
  additions: number
  deletions: number
}

export interface WorkerArtifactPreview {
  relativePath: string
  absolutePath: string
  content: string
  truncated: boolean
  isBinary: boolean
  sizeBytes: number
}

export interface WorkerArtifactsPayload {
  workerId: string
  runDir: string
  workspaceDir: string
  artifacts: WorkerArtifact[]
  file?: WorkerArtifactPreview
}

export interface BoardItemReadPayload {
  boardId: string
  item: BoardItem
  absolutePath: string
  content: string
  truncated: boolean
  isBinary: boolean
  sizeBytes: number
}

export type CrossModelTab = 'collaborate' | 'handoff'

export interface CrossModelDraft {
  agentId: string
  tab?: CrossModelTab
  title?: string
  prompt?: string
  label?: string
  role?: 'worker' | 'reviewer'
  isolation?: 'readonly' | 'isolated'
  contextMode?: ContextMode
  attachments?: ContextAttachment[]
  includeDiff?: boolean
  notifyParent?: boolean
  autoRoute?: boolean
  autoRouteStrategy?: 'different_provider' | 'different_family'
  defaultProviders?: string[]
  defaultTargets?: DirectModelTarget[]
  sourceWorkerId?: string
}

/** Picks a ready provider different from `currentProvider` when available (preferring signed-in entries). */
export function defaultOtherProvider(
  providers: readonly Provider[],
  currentProvider: string,
): { provider: string; model?: string } | null {
  const ready = providers.filter(providerAvailable)
  const picked =
    ready.find((p) => p.id !== currentProvider && p.signedIn) ??
    ready.find((p) => p.id !== currentProvider) ??
    ready.find((p) => p.signedIn) ??
    ready[0]
  if (!picked) return null
  const def = picked.models.find((m) => m.isDefault) ?? picked.models[0]
  return { provider: picked.id, model: def?.id }
}

/** Parses `agent.orchestration.route.response` into a typed Meta-Router preview. */
export function parseRoutePreview(payload: Record<string, unknown>): RoutePreview | null {
  const provider = typeof payload.provider === 'string' ? payload.provider : ''
  if (!provider) return null
  const rawCandidates = Array.isArray(payload.candidates) ? payload.candidates : []
  const candidates: RouteCandidatePreview[] = rawCandidates
    .map((entry): RouteCandidatePreview | null => {
      if (!entry || typeof entry !== 'object') return null
      const c = entry as Record<string, unknown>
      const p = typeof c.provider === 'string' ? c.provider : ''
      if (!p) return null
      return {
        provider: p,
        family: typeof c.family === 'string' ? c.family : undefined,
        label: typeof c.label === 'string' && c.label ? c.label : p,
        model: typeof c.model === 'string' ? c.model : undefined,
        signedIn: c.signedIn === true,
        remainingQuotaPct: typeof c.remainingQuotaPct === 'number' ? c.remainingQuotaPct : undefined,
        eligible: c.eligible === true,
        excludedReason: typeof c.excludedReason === 'string' ? c.excludedReason : undefined,
      }
    })
    .filter((c): c is RouteCandidatePreview => !!c)
  return {
    provider,
    family: typeof payload.family === 'string' ? payload.family : undefined,
    label: typeof payload.label === 'string' && payload.label ? payload.label : provider,
    model: typeof payload.model === 'string' ? payload.model : undefined,
    reason: typeof payload.reason === 'string' ? payload.reason : '',
    usedFallback: payload.usedFallback === true,
    candidates,
  }
}

/**
 * Plans 1 or N `agent.worker.spawn.request` payloads:
 * - Meta-Router auto-route (`route` set, no explicit `to`)
 * - Explicit single target or multi-target fan-out (with shared `wakeGroupId`)
 */
export function planWorkerSpawns(opts: {
  parent: Agent
  prompt: string
  label?: string
  role?: 'worker' | 'reviewer' | 'side' | 'compare'
  isolation: 'isolated' | 'readonly'
  notifyParent: boolean
  context?: WorkerContextSpec
  targets?: readonly DelegateTargetChoice[]
  route?: RouteSpec
  providers?: readonly Provider[]
  groupIdSeed?: string
}): Record<string, unknown>[] {
  const trimmed = opts.prompt.trim()
  if (!trimmed) return []
  const role = opts.role ?? 'worker'
  const isolation = role === 'reviewer' || opts.isolation === 'readonly' ? 'shared-readonly' : 'isolated'
  const contextPayload = opts.context
    ? {
        mode: opts.context.mode,
        ...(opts.context.attachments && opts.context.attachments.length > 0
          ? { attachments: opts.context.attachments }
          : {}),
        ...(opts.context.includeDiff ? { includeDiff: true } : {}),
      }
    : undefined

  if (opts.route) {
    return [
      {
        parentAgentId: opts.parent.id,
        route: opts.route,
        role,
        isolation,
        notifyParent: opts.notifyParent,
        label: opts.label?.trim() || trimmed.slice(0, 42),
        prompt: trimmed,
        ...(contextPayload ? { context: contextPayload } : {}),
      },
    ]
  }

  const targets = opts.targets ?? []
  if (targets.length === 0) return []
  const multi = targets.length > 1
  const wakeGroupId = multi ? `grp-${opts.groupIdSeed || Date.now().toString(36)}` : undefined
  const baseLabel = opts.label?.trim()
  const labelFor = (providerId: string) => {
    const pLabel = opts.providers?.find((p) => p.id === providerId)?.label ?? providerId
    if (!multi) return baseLabel || trimmed.slice(0, 42)
    return baseLabel ? `${baseLabel} · ${pLabel}` : `${pLabel} · ${trimmed.slice(0, 28)}`
  }

  return targets.map((target) => ({
    parentAgentId: opts.parent.id,
    to: target.model ? `${target.provider}:${target.model}` : target.provider,
    role,
    isolation,
    ...(isolation === 'isolated' && target.modeId ? { modeId: target.modeId } : {}),
    ...(wakeGroupId ? { wakeGroupId } : {}),
    notifyParent: opts.notifyParent,
    label: labelFor(target.provider),
    prompt: trimmed,
    ...(contextPayload ? { context: contextPayload } : {}),
  }))
}

/**
 * Resolves explicit relative paths to pass to `agent.worker.apply.request` for
 * selective git worktree apply OR selective `isolated-dir` artifact copy.
 * Always returns explicit paths in displayed order so truncated lists never
 * apply unseen files by accident.
 */
export function resolveSelectiveApplyPaths(allPaths: readonly string[], selected: ReadonlySet<string>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const path of allPaths) {
    if (!selected.has(path) || seen.has(path)) continue
    seen.add(path)
    out.push(path)
  }
  return out
}

/** Builds forward context attachments from a worker's latest reply and up to 4 isolated-dir artifacts. */
export function buildForwardAttachments(worker: Agent, reply: string, providerLabel?: string): ContextAttachment[] {
  const out: ContextAttachment[] = []
  const clean = reply.trim()
  if (clean) {
    const who = providerLabel || worker.model || worker.provider
    const name = worker.lineage?.label || worker.title
    out.push({
      kind: 'message',
      label: name ? `${who} · ${name}` : who,
      text: clean,
    })
  }
  const runDir = worker.lineage?.runDir?.replace(/\/+$/, '')
  const artifacts = worker.lineage?.artifacts ?? []
  if (worker.lineage?.isolation === 'isolated-dir' && runDir && artifacts.length > 0) {
    for (const art of artifacts.slice(0, 4)) {
      if (art.relativePath) {
        out.push({ kind: 'file', path: `${runDir}/${art.relativePath}` })
      }
    }
  }
  return out
}

/** Parses host-generated orchestration delivery headlines into a clean label & optional status badge. */
export function parseDeliveryHeadline(firstLine: string): {
  kind: 'single' | 'multi' | 'generic'
  label?: string
  count?: number
  status?: 'completed' | 'failed' | 'canceled'
} {
  const single = /^Worker result:\s*(.+?)\s*\([^,]+,\s*(completed|failed|canceled)\)\s*$/i.exec(firstLine)
  if (single) {
    return {
      kind: 'single',
      label: single[1].trim(),
      status: single[2].toLowerCase() as 'completed' | 'failed' | 'canceled',
    }
  }
  const multi = /^Coalesced results from (\d+) workers$/i.exec(firstLine)
  if (multi) {
    return { kind: 'multi', count: Number(multi[1]) }
  }
  return { kind: 'generic', label: firstLine }
}

/** Formats rolled-up tree stats (`orchStats`) into a compact label (e.g. `1m 12s · $0.08`). */
export function formatOrchStats(stats: AgentOrchStats | undefined): string {
  if (!stats) return ''
  const parts: string[] = []
  if (typeof stats.totalDurationMs === 'number' && stats.totalDurationMs >= 1000) {
    const secs = Math.round(stats.totalDurationMs / 1000)
    parts.push(secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`)
  }
  if (typeof stats.totalCostUsd === 'number' && stats.totalCostUsd > 0) {
    parts.push(stats.totalCostUsd < 0.01 ? `<$0.01` : `$${stats.totalCostUsd.toFixed(2)}`)
  }
  return parts.join(' · ')
}

/** Compact human-readable file size (`512 B`, `4.2 KB`, `1.1 MB`). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
