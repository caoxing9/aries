// Pure orchestration helpers shared across mobile screens and unit tests:
// squad summarization, worker priority ordering, single primary-CTA resolution,
// structured delivery parsing & worker matching, selective diff/artifact apply
// paths, direct @model spawn planning, and compact stats formatting.

import { globalAttentionCount, isCollaborationPaused, MAX_CONSECUTIVE_WORKER_FAILURES } from '@aries/core/attention'
import {
  type Agent,
  type AgentOrchStats,
  type BoardItem,
  bubbledPendingOf,
  isRunning,
  isWorkerActionableForApply,
  isSupervisedWorker,
  type Permission,
  type Provider,
  providerAvailable,
  type WorkerArtifact,
} from '@aries/core/model'
import { agentsOfWorkspace } from '@aries/core/session'
import { mostUrgent, type RowStatus, rowStatus } from '@aries/core/sidebar'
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

export type DeliveryStatus = 'completed' | 'interrupted' | 'failed' | 'canceled'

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

/** True when a worktree worker still has unapplied, unsettled file changes worth surfacing to the user. */
export function workerHasUnappliedDiff(w: Agent): boolean {
  const lineage = w.lineage
  if (
    lineage?.isolation !== 'worktree' ||
    lineage.appliedAt ||
    lineage.settledAt ||
    lineage.worktreeRemoved
  ) {
    return false
  }
  if (w.workerState?.deliverable && !isWorkerActionableForApply(w)) return false
  const diff = lineage.diffStat
  return !!diff && (diff.files.length > 0 || diff.additions > 0 || diff.deletions > 0)
}

/** True when an isolated-dir worker still has uncopied, unsettled artifacts worth surfacing to the user. */
export function workerHasUnappliedArtifacts(w: Agent): boolean {
  const lineage = w.lineage
  if (
    lineage?.isolation !== 'isolated-dir' ||
    lineage.appliedAt ||
    lineage.settledAt ||
    lineage.worktreeRemoved
  ) {
    return false
  }
  if (w.workerState?.deliverable && !isWorkerActionableForApply(w)) return false
  return (lineage.artifacts?.length ?? 0) > 0
}

function workerUrgencyRank(w: Agent): number {
  if (w.pending.length > 0) return 5
  if (isRunning(w)) return 4
  if (w.status === 'error' || w.lineage?.outcome === 'interrupted' || w.attentionReason === 'interrupted') return 3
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

export interface WorkerSubtreeIndex {
  get(parentId: string): Agent[] | undefined
}

/**
 * Builds a single O(N) direct-children adjacency map and resolves each
 * requested parent's supervised worker subtree (plus directly attached
 * promoted non-handoff children, matching `supervisedWorkersOf`) lazily on
 * demand so offscreen/intermediate workers never allocate eager subtrees.
 */
export function indexSupervisedWorkers(agents: Record<string, Agent>): WorkerSubtreeIndex {
  const direct = new Map<string, Agent[]>()
  for (const agent of Object.values(agents)) {
    if (agent.archived || agent.lineage?.role === 'handoff') continue
    const pid = agent.parentId
    const lineagePid = agent.lineage?.parentAgentId
    if (pid) {
      let list = direct.get(pid)
      if (!list) {
        list = []
        direct.set(pid, list)
      }
      list.push(agent)
    }
    if (lineagePid && lineagePid !== pid) {
      let list = direct.get(lineagePid)
      if (!list) {
        list = []
        direct.set(lineagePid, list)
      }
      list.push(agent)
    }
  }

  const cache = new Map<string, Agent[] | undefined>()
  return {
    get(parentId: string): Agent[] | undefined {
      if (cache.has(parentId)) return cache.get(parentId)
      if (!direct.has(parentId)) {
        cache.set(parentId, undefined)
        return undefined
      }
      const out: Agent[] = []
      const visited = new Set<string>([parentId])
      const queue: string[] = [parentId]
      while (queue.length > 0) {
        const cur = queue.shift()!
        const children = direct.get(cur)
        if (!children) continue
        for (const a of children) {
          if (visited.has(a.id)) continue
          // Only include promoted children directly attached to `parentId`; never descend into them.
          if (cur !== parentId && !isSupervisedWorker(a)) continue
          visited.add(a.id)
          out.push(a)
          if (isSupervisedWorker(a)) queue.push(a.id)
        }
      }
      const result = out.length > 0 ? out.sort((a, b) => a.createdAt.localeCompare(b.createdAt)) : undefined
      cache.set(parentId, result)
      return result
    },
  }
}

/** Computes a parent conversation's bubbled RowStatus across its supervised worker subtree in O(W). */
export function rowStatusFromWorkers(agent: Agent, workers: readonly Agent[]): RowStatus {
  const own = rowStatus(agent)
  if (workers.length === 0) return own
  const marks: RowStatus[] = [own]
  for (const child of workers) {
    if (child.archived || !isSupervisedWorker(child)) continue
    if (child.pending.length) marks.push('needs-you')
    else if (child.status === 'running' || child.status === 'initializing') marks.push('running')
    else if (child.requiresAttention && child.status === 'error') marks.push('failed')
  }
  return mostUrgent(marks)
}

export type BubbledPendingEntry = { agent: Agent; permission: Permission; fromWorker: boolean }

const MAX_SELECTOR_CACHE = 64

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  if (!map.has(key) && map.size >= MAX_SELECTOR_CACHE) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

const attentionCountCache = new WeakMap<Record<string, Agent>, number>()
const bubbledPendingCache = new WeakMap<Record<string, Agent>, Map<string, BubbledPendingEntry | undefined>>()
const lastBubbledPending = new Map<string, BubbledPendingEntry>()
const workspaceAgentsCache = new WeakMap<Record<string, Agent>, Map<string, Agent[]>>()
const lastWorkspaceAgents = new Map<string, Agent[]>()

/**
 * Memoizes `globalAttentionCount(agents)` by the `agents` map identity so
 * timeline-only stream commits pay O(1) across every mounted bell selector.
 */
export function cachedAttentionCount(agents: Record<string, Agent>): number {
  const hit = attentionCountCache.get(agents)
  if (hit !== undefined) return hit
  const count = globalAttentionCount(agents)
  attentionCountCache.set(agents, count)
  return count
}

/**
 * Memoizes the active bubbled pending permission by `(agents, agentId)` identity
 * and preserves reference stability across unrelated `agents` updates while
 * returning fresh permission & worker details immediately when they change.
 */
export function cachedBubbledPending(agents: Record<string, Agent>, agentId: string): BubbledPendingEntry | undefined {
  let byAgent = bubbledPendingCache.get(agents)
  if (!byAgent) {
    byAgent = new Map()
    bubbledPendingCache.set(agents, byAgent)
  }
  if (byAgent.has(agentId)) return byAgent.get(agentId)
  const raw = bubbledPendingOf(agents, agentId)[0]
  let stable = raw
  if (raw) {
    const prev = lastBubbledPending.get(agentId)
    if (prev && prev.agent === raw.agent && prev.permission === raw.permission && prev.fromWorker === raw.fromWorker) {
      stable = prev
    } else {
      setBounded(lastBubbledPending, agentId, raw)
    }
  } else {
    lastBubbledPending.delete(agentId)
  }
  setBounded(byAgent, agentId, stable)
  return stable
}

/**
 * Memoizes one sorted conversation array per `(agents, workspaceId)` identity
 * (bounded per snapshot) and preserves array reference stability across
 * unrelated `agents` updates. Callers exclude the active `agentId` locally.
 */
export function cachedWorkspaceAgents(agents: Record<string, Agent>, workspaceId: string | undefined): Agent[] {
  if (!workspaceId) return EMPTY_AGENTS
  let byWorkspace = workspaceAgentsCache.get(agents)
  if (!byWorkspace) {
    byWorkspace = new Map()
    workspaceAgentsCache.set(agents, byWorkspace)
  }
  const hit = byWorkspace.get(workspaceId)
  if (hit) return hit
  const list = agentsOfWorkspace(agents, workspaceId)
  const prev = lastWorkspaceAgents.get(workspaceId)
  const stable =
    list.length === 0
      ? EMPTY_AGENTS
      : prev && prev.length === list.length && prev.every((a, i) => a === list[i])
        ? prev
        : list
  if (stable.length > 0) setBounded(lastWorkspaceAgents, workspaceId, stable)
  else lastWorkspaceAgents.delete(workspaceId)
  setBounded(byWorkspace, workspaceId, stable)
  return stable
}

const EMPTY_AGENTS: Agent[] = []

type AgentsSnapshot = Record<string, Agent>

const supervisedIndexCache = new WeakMap<AgentsSnapshot, WorkerSubtreeIndex>()
const supervisedWorkersCache = new WeakMap<AgentsSnapshot, Map<string, Agent[]>>()
const lastSupervisedWorkers = new Map<string, Agent[]>()
const deliveryChildrenIndexCache = new WeakMap<AgentsSnapshot, Map<string, Agent[]>>()
const deliveryChildrenCache = new WeakMap<AgentsSnapshot, Map<string, Agent[]>>()
const lastDeliveryChildren = new Map<string, Agent[]>()
const latestAgentByTitleCache = new WeakMap<AgentsSnapshot, Map<string, string>>()

/** Releases strong cross-snapshot reference caches when switching hosts so prior-host agents are never retained. */
export function clearOrchestrationSelectorCaches(): void {
  lastBubbledPending.clear()
  lastWorkspaceAgents.clear()
  lastSupervisedWorkers.clear()
  lastDeliveryChildren.clear()
}

const sameAgents = (a: readonly Agent[], b: readonly Agent[]) => a.length === b.length && a.every((x, i) => x === b[i])

/**
 * Memoizes `compute()` per `(agents, key)` identity and keeps the previous
 * array reference when the new snapshot yields the same agents, so selectors
 * pay O(1) on timeline-only commits and subscribers skip unrelated agent updates.
 */
function stableAgentsByKey(
  snapshots: WeakMap<AgentsSnapshot, Map<string, Agent[]>>,
  last: Map<string, Agent[]>,
  agents: AgentsSnapshot,
  key: string,
  compute: () => Agent[],
): Agent[] {
  let byKey = snapshots.get(agents)
  if (!byKey) {
    byKey = new Map()
    snapshots.set(agents, byKey)
  }
  const hit = byKey.get(key)
  if (hit) return hit
  const list = compute()
  const prev = last.get(key)
  const stable = list.length === 0 ? EMPTY_AGENTS : prev && sameAgents(prev, list) ? prev : list
  if (stable.length > 0) setBounded(last, key, stable)
  else last.delete(key)
  setBounded(byKey, key, stable)
  return stable
}

/** One shared lazy `indexSupervisedWorkers(agents)` per `agents` snapshot. */
export function cachedSupervisedIndex(agents: AgentsSnapshot): WorkerSubtreeIndex {
  let index = supervisedIndexCache.get(agents)
  if (!index) {
    index = indexSupervisedWorkers(agents)
    supervisedIndexCache.set(agents, index)
  }
  return index
}

/**
 * `supervisedWorkersOf(agents, parentId)` through the shared cached index:
 * O(1) on repeat reads of the same snapshot, and the same array reference
 * across snapshots that changed none of this parent's workers.
 */
export function cachedSupervisedWorkers(agents: AgentsSnapshot, parentId: string): Agent[] {
  return stableAgentsByKey(
    supervisedWorkersCache,
    lastSupervisedWorkers,
    agents,
    parentId,
    () => cachedSupervisedIndex(agents).get(parentId) ?? EMPTY_AGENTS,
  )
}

function deliveryChildrenIndex(agents: AgentsSnapshot): Map<string, Agent[]> {
  let index = deliveryChildrenIndexCache.get(agents)
  if (index) return index
  index = new Map()
  const add = (parentId: string, agent: Agent) => {
    const list = index!.get(parentId)
    if (list) list.push(agent)
    else index!.set(parentId, [agent])
  }
  for (const agent of Object.values(agents)) {
    if (!isSupervisedWorker(agent)) continue
    const pid = agent.parentId
    const lineagePid = agent.lineage?.parentAgentId
    if (pid) add(pid, agent)
    if (lineagePid && lineagePid !== pid) add(lineagePid, agent)
  }
  deliveryChildrenIndexCache.set(agents, index)
  return index
}

/**
 * The candidates `matchDeliveredWorker` needs for a parent's delivery cards:
 * every direct supervised child, archived ones INCLUDED (so an archived
 * predecessor with the same label keeps the match ambiguous instead of a
 * historical card cross-linking to a newer worker). Built from one O(N)
 * index per `agents` snapshot and reference-stable across unrelated updates.
 */
export function cachedDeliveryCandidates(agents: AgentsSnapshot, parentId: string): Agent[] {
  return stableAgentsByKey(
    deliveryChildrenCache,
    lastDeliveryChildren,
    agents,
    parentId,
    () => deliveryChildrenIndex(agents).get(parentId) ?? EMPTY_AGENTS,
  )
}

/**
 * WeakMap-cached `title -> latestAgentId` lookup per `agents` snapshot so
 * `SentConversationChip` selectors pay O(1) with zero allocations on every 32 ms
 * timeline stream commit.
 */
export function cachedLatestAgentIdByTitle(agents: AgentsSnapshot, title: string): string | undefined {
  let index = latestAgentByTitleCache.get(agents)
  if (!index) {
    const best = new Map<string, Agent>()
    for (const a of Object.values(agents)) {
      const prev = best.get(a.title)
      if (!prev || a.updatedAt > prev.updatedAt) best.set(a.title, a)
    }
    index = new Map()
    for (const [k, a] of best) index.set(k, a.id)
    latestAgentByTitleCache.set(agents, index)
  }
  return index.get(title)
}

/** Rolls up a parent conversation's pre-grouped workers into a glanceable squad summary in O(W). */
export function summarizeSquadFromWorkers(agent: Agent, rawWorkers: readonly Agent[]): ConversationSquadSummary {
  const workers = sortWorkersForDisplay(rawWorkers)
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
  const paused = isCollaborationPaused(agent)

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

/** Rolls up a parent conversation's supervised workers and collaboration health for glanceable mobile display. */
export function summarizeConversationSquad(agent: Agent, agents: Record<string, Agent>): ConversationSquadSummary {
  return summarizeSquadFromWorkers(agent, cachedSupervisedWorkers(agents, agent.id))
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
  const canApply = isWorkerActionableForApply(worker)

  if (isWorktree && hasDiff && canApply) {
    return { kind: 'diff', fileCount: diff.files.length, emphasized: true }
  }
  if (
    isIsoDir &&
    artifacts.length > 0 &&
    canApply
  ) {
    return { kind: 'artifacts', count: artifacts.length, emphasized: true }
  }
  if (isWorktree && hasDiff && canApply) {
    return { kind: 'diff', fileCount: diff.files.length, emphasized: false }
  }
  if (isIsoDir && artifacts.length > 0 && canApply) {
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
  const rawModel = clean.slice(slash + 1).trim()
  const model = rawModel.includes('/') ? rawModel.slice(rawModel.lastIndexOf('/') + 1).trim() : rawModel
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
  const single = /^Worker result:\s*(.+)\s+\(([^,()]+),\s*(completed|interrupted|failed|canceled)\)\s*$/i.exec(
    firstLine.trim(),
  )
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
    const bulletRe = /^-\s+(.+)\s+\(([^()]+)\)\s*·\s*(completed|interrupted|failed|canceled)\s*$/i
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
