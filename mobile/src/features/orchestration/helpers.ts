// Pure orchestration helpers shared across mobile screens and unit tests:
// squad summarization, worker priority ordering, single primary-CTA resolution,
// structured delivery parsing & worker matching, selective diff/artifact apply
// paths, direct @model spawn planning, and compact stats formatting.

import { MAX_CONSECUTIVE_WORKER_FAILURES } from '@aries/core/attention'
import {
  type Agent,
  type AgentOrchStats,
  type BoardItem,
  isRunning,
  type Provider,
  providerAvailable,
  supervisedWorkersOf,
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

export interface ConversationSquadSummary {
  workers: Agent[]
  runningCount: number
  waitingCount: number
  failedCount: number
  additions: number
  deletions: number
  breakerTripped: boolean
  paused: boolean
  queuedCount: number
  participantProviders: string[]
  featuredWorker?: Agent
}

export type DeliveryStatus = 'completed' | 'failed' | 'canceled'

export interface DeliveryEntry {
  label: string
  provider?: string
  model?: string
  status?: DeliveryStatus
}

export interface ParsedDelivery {
  kind: 'single' | 'multi' | 'generic'
  count?: number
  entries: DeliveryEntry[]
  extraText: string
}

export type WorkerPrimaryAction =
  | { kind: 'stop' }
  | { kind: 'diff'; fileCount: number; emphasized: boolean }
  | { kind: 'artifacts'; count: number; emphasized: boolean }
  | { kind: 'send-to-main'; emphasized: false }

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

/** True when a worktree worker still has unapplied file changes worth surfacing. */
export function workerHasUnappliedDiff(w: Agent): boolean {
  const lineage = w.lineage
  if (lineage?.isolation !== 'worktree' || lineage.appliedAt || lineage.worktreeRemoved) return false
  const diff = lineage.diffStat
  return !!diff && (diff.files.length > 0 || diff.additions > 0 || diff.deletions > 0)
}

/** True when an isolated-dir worker still has uncopied artifacts. */
export function workerHasUnappliedArtifacts(w: Agent): boolean {
  const lineage = w.lineage
  if (lineage?.isolation !== 'isolated-dir' || lineage.appliedAt || lineage.worktreeRemoved) return false
  return (lineage.artifacts?.length ?? 0) > 0
}

function workerUrgencyRank(w: Agent): number {
  if (w.pending.length > 0) return 5
  if (isRunning(w)) return 4
  if (w.status === 'error') return 3
  if (workerHasUnappliedDiff(w) || workerHasUnappliedArtifacts(w)) return 2
  if (w.requiresAttention) return 1
  return 0
}

/** Orders supervised workers by urgency (waiting approval → running → failed → ready to apply → recent). */
export function sortWorkersForDisplay(workers: readonly Agent[]): Agent[] {
  return [...workers].sort((a, b) => {
    const rank = workerUrgencyRank(b) - workerUrgencyRank(a)
    if (rank !== 0) return rank
    return (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt)
  })
}

/** Rolls up a parent conversation's supervised workers and collaboration health for glanceable mobile display. */
export function summarizeConversationSquad(agent: Agent, agents: Record<string, Agent>): ConversationSquadSummary {
  const workers = sortWorkersForDisplay(supervisedWorkersOf(agents, agent.id))
  let runningCount = 0
  let waitingCount = 0
  let failedCount = 0
  let additions = 0
  let deletions = 0
  const participantProviders: string[] = []

  if (workers.length > 0 && agent.provider) {
    participantProviders.push(agent.provider)
  }

  for (const w of workers) {
    if (isRunning(w)) runningCount++
    waitingCount += w.pending.length
    if (w.status === 'error') failedCount++
    const diff = w.lineage?.diffStat
    if (diff) {
      additions += diff.additions
      deletions += diff.deletions
    }
    if (w.provider && !participantProviders.includes(w.provider)) {
      participantProviders.push(w.provider)
    }
  }

  const breakerTripped = (agent.consecutiveWorkerFailures ?? 0) >= MAX_CONSECUTIVE_WORKER_FAILURES
  const paused = !!agent.collaborationStopped || breakerTripped

  return {
    workers,
    runningCount,
    waitingCount,
    failedCount,
    additions,
    deletions,
    breakerTripped,
    paused,
    queuedCount: agent.pendingInboxCount ?? 0,
    participantProviders,
    featuredWorker: workers[0],
  }
}

/**
 * Resolves the single most relevant primary CTA for `WorkerScreen` based on the worker's
 * current lifecycle state, avoiding horizontal chip clutter on phones.
 */
export function resolveWorkerPrimaryAction(
  worker: Agent,
  opts: { hasParent: boolean; hasReply: boolean },
): WorkerPrimaryAction | null {
  if (isRunning(worker)) return { kind: 'stop' }
  const lineage = worker.lineage
  const isWorktree = lineage?.isolation === 'worktree' && !lineage.worktreeRemoved
  const isIsoDir = lineage?.isolation === 'isolated-dir' && !lineage.worktreeRemoved
  const diff = lineage?.diffStat
  const hasDiff = !!diff && (diff.files.length > 0 || diff.additions > 0 || diff.deletions > 0)
  const artifacts = lineage?.artifacts ?? []

  if (isWorktree && hasDiff && !lineage?.appliedAt) {
    return { kind: 'diff', fileCount: diff.files.length, emphasized: true }
  }
  if (isIsoDir && artifacts.length > 0 && !lineage?.appliedAt) {
    return { kind: 'artifacts', count: artifacts.length, emphasized: true }
  }
  if (isWorktree && hasDiff) {
    return { kind: 'diff', fileCount: diff.files.length, emphasized: false }
  }
  if (isIsoDir && artifacts.length > 0) {
    return { kind: 'artifacts', count: artifacts.length, emphasized: false }
  }
  if (opts.hasParent && opts.hasReply) {
    return { kind: 'send-to-main', emphasized: false }
  }
  return null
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

function splitWho(who: string): { provider: string; model?: string } {
  const clean = who.trim()
  const slash = clean.indexOf('/')
  if (slash <= 0) return { provider: clean }
  const provider = clean.slice(0, slash).trim()
  const model = clean.slice(slash + 1).trim()
  return model ? { provider, model } : { provider }
}

/** Parses host-generated orchestration delivery headlines into a clean label, provider & status badge. */
export function parseDeliveryHeadline(firstLine: string): {
  kind: 'single' | 'multi' | 'generic'
  label?: string
  provider?: string
  model?: string
  count?: number
  status?: DeliveryStatus
} {
  const single = /^Worker result:\s*(.+)\s+\(([^,()]+),\s*(completed|failed|canceled)\)\s*$/i.exec(firstLine.trim())
  if (single) {
    const { provider, model } = splitWho(single[2])
    return {
      kind: 'single',
      label: single[1].trim(),
      provider,
      ...(model ? { model } : {}),
      status: single[3].toLowerCase() as DeliveryStatus,
    }
  }
  const multi = /^Coalesced results from (\d+) workers$/i.exec(firstLine.trim())
  if (multi) {
    return { kind: 'multi', count: Number(multi[1]) }
  }
  return { kind: 'generic', label: firstLine.trim() }
}

/** Parses an orchestration delivery message (single or coalesced multi-worker) into structured cards. */
export function parseDeliveryMessage(text: string): ParsedDelivery {
  const lines = text.split('\n')
  const firstLine = lines[0] ?? ''
  const rest = lines.slice(1)
  const head = parseDeliveryHeadline(firstLine)

  if (head.kind === 'single') {
    return {
      kind: 'single',
      entries: [
        {
          label: head.label ?? '',
          provider: head.provider,
          model: head.model,
          status: head.status,
        },
      ],
      extraText: rest.join('\n').trim(),
    }
  }

  if (head.kind === 'multi') {
    const entries: DeliveryEntry[] = []
    const extra: string[] = []
    const bulletRe = /^-\s+(.+)\s+\(([^()]+)\)\s*·\s*(completed|failed|canceled)\s*$/i
    for (const line of rest) {
      const m = bulletRe.exec(line.trim())
      if (m) {
        const { provider, model } = splitWho(m[2])
        entries.push({
          label: m[1].trim(),
          provider,
          model,
          status: m[3].toLowerCase() as DeliveryStatus,
        })
      } else if (line.trim()) {
        extra.push(line)
      }
    }
    return {
      kind: 'multi',
      count: head.count ?? entries.length,
      entries,
      extraText: extra.join('\n').trim(),
    }
  }

  return {
    kind: 'generic',
    entries: head.label ? [{ label: head.label }] : [],
    extraText: rest.join('\n').trim(),
  }
}

/**
 * Matches a parsed delivery entry back to a live supervised worker only when the
 * match is unambiguous across label, provider, and (when present) model.
 * Pass all child workers (including archived) and optional `deliveredAt` ISO
 * timestamp so archived predecessors and later same-label workers cannot be
 * cross-linked.
 */
export function matchDeliveredWorker(
  entry: DeliveryEntry,
  workers: readonly Agent[],
  deliveredAt?: string,
): Agent | undefined {
  const needle = entry.label.trim().toLowerCase()
  if (!needle) return undefined
  const deliveredMs = deliveredAt ? Date.parse(deliveredAt) : Number.NaN
  const labelOf = (w: Agent) => (w.lineage?.label || w.title || w.id).trim().toLowerCase()
  let candidates = workers.filter((w) => labelOf(w) === needle)
  if (entry.provider) {
    candidates = candidates.filter((w) => w.provider === entry.provider)
  }
  if (entry.model) {
    candidates = candidates.filter((w) => w.model === entry.model)
  }
  if (Number.isFinite(deliveredMs)) {
    candidates = candidates.filter((w) => {
      const createdMs = w.createdAt ? Date.parse(w.createdAt) : Number.NaN
      return !Number.isFinite(createdMs) || createdMs <= deliveredMs
    })
  }
  if (candidates.length !== 1) return undefined
  return candidates[0].archived ? undefined : candidates[0]
}

/** Extracts a concise plain-text preview snippet (up to `maxChars`) from a Markdown assistant reply. */
export function conciseReplyExcerpt(text: string, maxChars = 160): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`~>]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned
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
