import {
  type GlobalAttentionSummary,
  globalAttentionCount,
  globalAttentionSummary,
  isCollaborationPaused,
  MAX_CONSECUTIVE_WORKER_FAILURES,
} from './attention'
import {
  type Agent,
  type AgentOrchStats,
  bubbledPendingOf,
  hasWorkerWorktreeDiff,
  isRunning,
  isSupervisedWorker,
  isWorkerActionableForApply,
  type Permission,
  supervisedWorkersOf,
} from './model'
import { agentsOfWorkspace } from './session'
import { mostUrgent, type RowStatus, rowStatus } from './sidebar'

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

export type WorkerPrimaryAction =
  | { kind: 'stop' }
  | { kind: 'diff'; fileCount: number; emphasized: boolean }
  | { kind: 'artifacts'; count: number; emphasized: boolean }
  | { kind: 'send-to-main'; emphasized: false }

export interface WorkerSubtreeIndex {
  get(parentId: string): Agent[] | undefined
}

export type BubbledPendingEntry = { agent: Agent; permission: Permission; fromWorker: boolean }

type AgentsSnapshot = Record<string, Agent>

const EMPTY_AGENTS: Agent[] = []
const MAX_SELECTOR_CACHE = 64

export function workerHasUnappliedDiff(w: Agent): boolean {
  return w.workerState?.deliverable?.kind === 'worktree' && isWorkerActionableForApply(w)
}

export function workerHasUnappliedArtifacts(w: Agent): boolean {
  return w.workerState?.deliverable?.kind === 'artifacts' && isWorkerActionableForApply(w)
}

function displayUrgencyRank(w: Agent): number {
  if (w.pending.length > 0) return 5
  if (isRunning(w)) return 4
  if (w.status === 'error' || w.lineage?.outcome === 'interrupted' || w.attentionReason === 'interrupted') return 3
  if (workerHasUnappliedDiff(w) || workerHasUnappliedArtifacts(w)) return 2
  if (w.requiresAttention) return 1
  return 0
}

export function sortWorkersForDisplay(workers: readonly Agent[]): Agent[] {
  return [...workers].sort((a, b) => {
    const rank = displayUrgencyRank(b) - displayUrgencyRank(a)
    if (rank !== 0) return rank
    return (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt)
  })
}

export function indexSupervisedWorkers(agents: AgentsSnapshot): WorkerSubtreeIndex {
  return {
    get(parentId: string): Agent[] | undefined {
      const list = supervisedWorkersOf(agents, parentId)
      return list.length > 0 ? list : undefined
    },
  }
}

export function rowStatusFromWorkers(agent: Agent, workers: readonly Agent[]): RowStatus {
  const own = rowStatus(agent)
  if (workers.length === 0) return own
  const marks: RowStatus[] = [own]
  for (const child of workers) {
    if (child.archived || !isSupervisedWorker(child)) continue
    if (child.pending.length) marks.push('needs-you')
    else if (isRunning(child)) marks.push('running')
    else if (child.requiresAttention && child.status === 'error') marks.push('failed')
  }
  return mostUrgent(marks)
}

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  if (!map.has(key) && map.size >= MAX_SELECTOR_CACHE) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

let bubbledPendingCache = new WeakMap<AgentsSnapshot, Map<string, BubbledPendingEntry | undefined>>()
const lastBubbledPending = new Map<string, BubbledPendingEntry>()
let workspaceAgentsCache = new WeakMap<AgentsSnapshot, Map<string, Agent[]>>()
const lastWorkspaceAgents = new Map<string, Agent[]>()
let supervisedIndexCache = new WeakMap<AgentsSnapshot, WorkerSubtreeIndex>()
let supervisedWorkersCache = new WeakMap<AgentsSnapshot, Map<string, Agent[]>>()
const lastSupervisedWorkers = new Map<string, Agent[]>()
let latestAgentByTitleCache = new WeakMap<AgentsSnapshot, Map<string, string>>()
let stableAttentionSummaryCache = new WeakMap<AgentsSnapshot, GlobalAttentionSummary>()
let lastAttentionSummary: GlobalAttentionSummary | null = null

export function clearOrchestrationSelectorCaches(): void {
  bubbledPendingCache = new WeakMap()
  lastBubbledPending.clear()
  workspaceAgentsCache = new WeakMap()
  lastWorkspaceAgents.clear()
  supervisedIndexCache = new WeakMap()
  supervisedWorkersCache = new WeakMap()
  lastSupervisedWorkers.clear()
  latestAgentByTitleCache = new WeakMap()
  stableAttentionSummaryCache = new WeakMap()
  lastAttentionSummary = null
}

const sameAgents = (a: readonly Agent[], b: readonly Agent[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i])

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

export function cachedAttentionCount(agents: AgentsSnapshot): number {
  return globalAttentionCount(agents)
}

export function cachedBubbledPending(agents: AgentsSnapshot, agentId: string): BubbledPendingEntry | undefined {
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

export function cachedWorkspaceAgents(agents: AgentsSnapshot, workspaceId: string | undefined): Agent[] {
  if (!workspaceId) return EMPTY_AGENTS
  return stableAgentsByKey(workspaceAgentsCache, lastWorkspaceAgents, agents, workspaceId, () =>
    agentsOfWorkspace(agents, workspaceId),
  )
}

function sameAttentionSummary(a: GlobalAttentionSummary, b: GlobalAttentionSummary): boolean {
  if (a === b) return true
  if (
    a.total !== b.total ||
    a.decisions.length !== b.decisions.length ||
    a.problems.length !== b.problems.length ||
    a.readyWorkers.length !== b.readyWorkers.length
  ) {
    return false
  }
  for (let i = 0; i < a.decisions.length; i++) {
    const x = a.decisions[i]
    const y = b.decisions[i]
    if (x.agent !== y.agent || x.parent !== y.parent || x.permission !== y.permission) return false
  }
  for (let i = 0; i < a.problems.length; i++) {
    if (a.problems[i] !== b.problems[i]) return false
  }
  for (let i = 0; i < a.readyWorkers.length; i++) {
    if (a.readyWorkers[i] !== b.readyWorkers[i]) return false
  }
  return true
}

export function cachedStableAttentionSummary(agents: AgentsSnapshot): GlobalAttentionSummary {
  const hit = stableAttentionSummaryCache.get(agents)
  if (hit) return hit
  const summary = globalAttentionSummary(agents)
  const stable =
    lastAttentionSummary && sameAttentionSummary(lastAttentionSummary, summary) ? lastAttentionSummary : summary
  lastAttentionSummary = stable
  stableAttentionSummaryCache.set(agents, stable)
  return stable
}

export function cachedSupervisedIndex(agents: AgentsSnapshot): WorkerSubtreeIndex {
  let index = supervisedIndexCache.get(agents)
  if (!index) {
    index = indexSupervisedWorkers(agents)
    supervisedIndexCache.set(agents, index)
  }
  return index
}

export function cachedSupervisedWorkers(agents: AgentsSnapshot, parentId: string): Agent[] {
  return stableAgentsByKey(
    supervisedWorkersCache,
    lastSupervisedWorkers,
    agents,
    parentId,
    () => cachedSupervisedIndex(agents).get(parentId) ?? EMPTY_AGENTS,
  )
}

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

export function resolveWorkerPrimaryAction(
  worker: Agent,
  opts: { hasParent: boolean; hasReply: boolean },
): WorkerPrimaryAction | null {
  if (isRunning(worker)) return { kind: 'stop' }
  const lineage = worker.lineage
  const isWorktree = lineage?.isolation === 'worktree' && !lineage.worktreeRemoved
  const isIsoDir = lineage?.isolation === 'isolated-dir' && !lineage.worktreeRemoved
  const diff = lineage?.diffStat
  const hasDiff = !!diff && hasWorkerWorktreeDiff(worker)
  const artifacts = lineage?.artifacts ?? []
  const canApply = isWorkerActionableForApply(worker)

  if (isWorktree && hasDiff && canApply) {
    return { kind: 'diff', fileCount: diff.files.length, emphasized: true }
  }
  if (isIsoDir && artifacts.length > 0 && canApply) {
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

export function formatOrchStats(stats: AgentOrchStats | undefined): string {
  if (!stats) return ''
  const parts: string[] = []
  if (typeof stats.totalDurationMs === 'number' && stats.totalDurationMs >= 1000) {
    const secs = Math.round(stats.totalDurationMs / 1000)
    parts.push(secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`)
  }
  if (typeof stats.totalCostUsd === 'number' && stats.totalCostUsd > 0) {
    parts.push(stats.totalCostUsd < 0.01 ? '<$0.01' : `$${stats.totalCostUsd.toFixed(2)}`)
  }
  return parts.join(' · ')
}
