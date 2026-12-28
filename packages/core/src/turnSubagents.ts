import type { Subagent } from './conversation'
import {
  type Agent,
  type Provider,
  type WorkerDiffStat,
  isRunning,
  isWaitingOnWorkers,
  workerExecutionReason,
  workerOutcome,
} from './model'
import { cleanModelId } from './mentions'
import {
  type ExtractedToolWorker,
  extractOrchestrationOutputObject,
  extractOrchestrationToolWorkers,
  isOrchestrationToolErrorOutput,
  isPeerOrchestrationOutput,
  orchestrationToolAction,
  shellOrchestrationActions,
} from './orchTool'
import {
  type ChildNameFormatContext,
  type ChildOrigin,
  type ChildRoleKey,
  type DockCrownMode,
  type SubagentDockModel,
  type SubtaskSortOrder,
  type UnifiedChild,
  DEFAULT_SUBTASK_SORT_ORDER,
  childKey,
  childOutcome,
  indexUnifiedChildren,
  isChildWaiting,
  nativeOrigin,
  nativeSubagentOutcome,
  nativeSubagentSubtitle,
  summarizeUnifiedChildren,
  workerOrigin,
  workerRoleKey,
} from './subagents'
import { type Item, parseOrchestrationDelivery, stableItemId } from './timeline'

type Tool = Extract<Item, { kind: 'tool' }>

export type ChildLifecycle = 'waiting' | 'running' | 'terminal'

export function childLifecycle(child: UnifiedChild): ChildLifecycle {
  if (isChildWaiting(child)) return 'waiting'
  const out = childOutcome(child)
  if (out === 'running' || out === 'waiting') return 'running'
  return 'terminal'
}

export function isChildActive(child: UnifiedChild): boolean {
  return childLifecycle(child) !== 'terminal'
}

const ARIES_ORCH_MCP_NAME_RE = /^(?:mcp tool\s+)?(?:[\w.:/-]+(?:__|[./:]))?aries[_-]orch$/i
const LEGACY_AGY_ORCH_MCP_NAME_RE = /^mcp tool\s+aries[_-]orch$/i
const ORCH_QUIET_ACTIONS = new Set([
  'targets',
  'route',
  'status',
  'list',
  'read',
  'diff',
  'artifacts',
  'cleanup',
  'cancel',
  'board',
  'board_list',
  'board_read',
  'board_publish',
  'board_update',
  'board_delete',
])
const ORCH_ACTIVE_SHELL_ACTIONS = new Set(['delegate', 'spawn', 'wait'])
const ORCH_EVIDENCE_ACTIONS = new Set(['delegate', 'spawn', 'wait', 'send', 'read', 'apply'])

function isAriesOrchMcpTool(item: Tool): boolean {
  const name = item.name.trim()
  if (item.detailType === 'shell' || item.detail.type === 'shell') {
    return LEGACY_AGY_ORCH_MCP_NAME_RE.test(name)
  }
  if (item.detailType !== 'unknown' && item.detailType !== '' && item.detailType !== 'mcp') return false
  return ARIES_ORCH_MCP_NAME_RE.test(name)
}

function shellCommandOf(item: Tool): string {
  return typeof item.detail.command === 'string' && item.detail.command ? item.detail.command : item.summary
}

export function isOrchToolCall(item: Item): boolean {
  if (item.kind !== 'tool') return false
  if (isAriesOrchMcpTool(item)) {
    const action = orchestrationToolAction(item.detail)
    if (action === 'send' && isPeerOrchestrationOutput(item.detail)) return false
    return action === undefined || !ORCH_QUIET_ACTIONS.has(action)
  }
  if (item.detailType === 'shell' || item.detail.type === 'shell') {
    return shellOrchestrationActions(shellCommandOf(item)).some((a) => ORCH_ACTIVE_SHELL_ACTIONS.has(a))
  }
  return false
}

export function isOrchEvidenceTool(item: Item): boolean {
  if (item.kind !== 'tool') return false
  if (isAriesOrchMcpTool(item)) {
    const action = orchestrationToolAction(item.detail)
    if (action === 'send' && isPeerOrchestrationOutput(item.detail)) return false
    return action !== undefined && ORCH_EVIDENCE_ACTIONS.has(action)
  }
  if (item.detailType === 'shell' || item.detail.type === 'shell') {
    return shellOrchestrationActions(shellCommandOf(item)).some((a) => ORCH_EVIDENCE_ACTIONS.has(a))
  }
  return false
}

export function isOrchToolFailed(item: Tool): boolean {
  if (item.status === 'failed') return true
  const isShell = item.detailType === 'shell' || item.detail.type === 'shell'
  const isOrchMcp = isAriesOrchMcpTool(item)
  if (!isOrchMcp && isShell) return false
  if (item.detail.outputIsError === true) return true
  const rawOut = item.detail.output
  if (
    rawOut &&
    typeof rawOut === 'object' &&
    !Array.isArray(rawOut) &&
    (rawOut as Record<string, unknown>).isError === true
  ) {
    return true
  }
  if (!isOrchMcp) return false
  if (isOrchestrationToolErrorOutput(rawOut)) return true
  const out = extractOrchestrationOutputObject(rawOut)
  return out?.isError === true
}

export function isDockedSubagentToolItem(item: Item | undefined): boolean {
  if (item?.kind !== 'tool') return false
  if (item.detailType === 'sub_agent') return true
  if (isOrchToolFailed(item)) return false
  if (!isOrchToolCall(item)) return false
  if (item.status === 'canceled' && cachedToolWorkers(item).length === 0) return false
  return true
}

export interface NativeToolObservation {
  index: number
  callId: string
  name: string
  summary: string
  status: string
  subAgentType: string
  isSwarm: boolean
  explicitSubIds: string[]
  swarmHandles: string[]
  firstLine80: string
  stableKey: string
}

export interface WorkerObservation {
  index: number
  source: 'delivery' | 'tool'
  sourceAction?: string
  workerId: string
  label: string
  provider: string
  model?: string
  role?: string
  status?: string
  group?: string
  isolation?: string
  diffStat?: WorkerDiffStat
  error?: string
  hasOutcome: boolean
  deliveryKey?: string
}

export interface TurnSubagentEvidence {
  start: number
  body: number
  end: number
  turnKey: string
  deliveries: number[]
  orchToolIndices: number[]
  nativeToolIndices: number[]
  workerObservations: WorkerObservation[]
  nativeObservations: NativeToolObservation[]
  hasRunningTool: boolean
  hasAny: boolean
}

const toolWorkerCache = new WeakMap<Tool, ExtractedToolWorker[]>()

function cachedToolWorkers(tool: Tool): ExtractedToolWorker[] {
  const hit = toolWorkerCache.get(tool)
  if (hit) return hit
  const extracted = extractOrchestrationToolWorkers(tool)
  toolWorkerCache.set(tool, extracted)
  return extracted
}

function firstLineTrimmed(raw: string, maxChars: number): string {
  const line =
    raw
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? ''
  if (!line) return ''
  const chars = Array.from(line)
  return chars.length <= maxChars ? line : chars.slice(0, maxChars).join('')
}

const SWARM_HANDLE_TOKEN_RE = /^@[A-Za-z0-9_-]+$/

function extractSwarmHandles(description: string): string[] {
  const head = (description.split(' — ')[0] ?? description).trim()
  if (!head) return []
  const parts = head
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length === 0 || !parts.every((p) => SWARM_HANDLE_TOKEN_RE.test(p))) {
    return []
  }
  const handles: string[] = []
  for (const p of parts) {
    const h = p.toLowerCase()
    if (!handles.includes(h)) handles.push(h)
  }
  return handles
}

function nativeObservationOf(tool: Tool, index: number): NativeToolObservation {
  const subAgentType = typeof tool.detail.subAgentType === 'string' ? tool.detail.subAgentType.trim() : ''
  const isSwarm = subAgentType.toLowerCase() === 'swarm' || tool.name.trim().toLowerCase() === 'swarm'
  const explicitSubIds: string[] = []
  if (Array.isArray(tool.detail.subagentIds)) {
    for (const id of tool.detail.subagentIds) {
      if (typeof id === 'string' && id.trim() && !explicitSubIds.includes(id.trim())) {
        explicitSubIds.push(id.trim())
      }
    }
  }
  if (typeof tool.detail.subagentId === 'string' && tool.detail.subagentId.trim()) {
    const id = tool.detail.subagentId.trim()
    if (!explicitSubIds.includes(id)) explicitSubIds.push(id)
  }
  const desc = typeof tool.detail.description === 'string' ? tool.detail.description : tool.summary
  const summary = tool.summary || desc || ''
  const stableKey = tool.callId || stableItemId(tool) || `native-tool:${index}`
  return {
    index,
    callId: tool.callId,
    name: tool.name,
    summary,
    status: tool.status,
    subAgentType,
    isSwarm,
    explicitSubIds,
    swarmHandles: isSwarm ? extractSwarmHandles(desc || summary) : [],
    firstLine80: firstLineTrimmed(desc || summary, 80),
    stableKey,
  }
}

export function collectTurnSubagentEvidence(
  items: readonly Item[],
  start: number,
  body: number,
  end: number,
): TurnSubagentEvidence {
  const deliveries: number[] = []
  const orchToolIndices: number[] = []
  const nativeToolIndices: number[] = []
  const workerObservations: WorkerObservation[] = []
  const nativeObservations: NativeToolObservation[] = []
  let hasRunningTool = false

  for (let i = body; i < end; i++) {
    const it = items[i]
    if (!it) continue
    if (it.kind === 'user' && it.source === 'orchestration') {
      const parsed = parseOrchestrationDelivery(it)
      if (!parsed.length) continue
      deliveries.push(i)
      const baseKey = stableItemId(it) ?? (it.messageId ? `u:${it.messageId}` : `del:${i - body}`)
      for (let ord = 0; ord < parsed.length; ord++) {
        const w = parsed[ord]
        workerObservations.push({
          index: i,
          source: 'delivery',
          workerId: w.workerId,
          label: w.label,
          provider: w.provider,
          model: w.model,
          role: w.role,
          status: w.status || w.workerState?.phase || 'completed',
          group: w.group,
          isolation: w.isolation,
          diffStat: w.diffStat,
          error: w.error || w.workerState?.interruption?.message,
          hasOutcome: true,
          deliveryKey: `${baseKey}:${ord}`,
        })
      }
      continue
    }
    if (it.kind !== 'tool') continue
    if (it.detailType === 'sub_agent') {
      nativeToolIndices.push(i)
      if (it.status === 'running') hasRunningTool = true
      nativeObservations.push(nativeObservationOf(it, i))
      continue
    }
    if (isOrchToolFailed(it)) continue
    const isDocked = isOrchToolCall(it)
    const isEv = isDocked || isOrchEvidenceTool(it)
    if (!isEv) continue
    const extracted = cachedToolWorkers(it)
    if (isDocked && it.status === 'running') hasRunningTool = true
    if (extracted.length > 0) {
      orchToolIndices.push(i)
      for (const w of extracted) {
        workerObservations.push({
          index: i,
          source: 'tool',
          sourceAction: w.sourceAction,
          workerId: w.workerId,
          label: w.label ?? '',
          provider: w.provider ?? '',
          model: w.model,
          role: w.role,
          status: w.status,
          group: w.group,
          isolation: w.isolation,
          diffStat: w.diffStat,
          error: w.error,
          hasOutcome: w.hasOutcome === true,
        })
      }
    }
  }

  const hasAny =
    deliveries.length > 0 ||
    nativeToolIndices.length > 0 ||
    workerObservations.some((o) => o.workerId || o.source === 'delivery')

  const leadItem = items[start]
  const turnKey =
    stableItemId(leadItem) ??
    (leadItem?.kind === 'user' && leadItem.messageId ? `u:${leadItem.messageId}` : undefined) ??
    (leadItem?.kind === 'user' && leadItem.at ? `at:${leadItem.at}` : undefined) ??
    (nativeObservations[0]?.stableKey ? `n:${nativeObservations[0].stableKey}` : undefined) ??
    (workerObservations[0]?.workerId ? `w:${workerObservations[0].workerId}` : undefined) ??
    (workerObservations[0]?.deliveryKey ? `d:${workerObservations[0].deliveryKey}` : undefined) ??
    'head'

  return {
    start,
    body,
    end,
    turnKey,
    deliveries,
    orchToolIndices,
    nativeToolIndices,
    workerObservations,
    nativeObservations,
    hasRunningTool,
    hasAny,
  }
}

export function extractLastTurnEvidence(items: readonly Item[]): TurnSubagentEvidence {
  if (!items.length) {
    return {
      start: 0,
      body: 0,
      end: 0,
      turnKey: 'empty',
      deliveries: [],
      orchToolIndices: [],
      nativeToolIndices: [],
      workerObservations: [],
      nativeObservations: [],
      hasRunningTool: false,
      hasAny: false,
    }
  }
  let start = 0
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user' && it.source !== 'orchestration' && it.source !== 'peer' && it.source !== 'limit') {
      start = i
      break
    }
  }
  const lead = items[start]
  const hasHuman =
    lead?.kind === 'user' && lead.source !== 'orchestration' && lead.source !== 'peer' && lead.source !== 'limit'
  const body = hasHuman ? start + 1 : start
  return collectTurnSubagentEvidence(items, start, body, items.length)
}

export function sameTurnSubagentEvidence(a: TurnSubagentEvidence, b: TurnSubagentEvidence): boolean {
  if (a === b) return true
  if (
    a.start !== b.start ||
    a.body !== b.body ||
    a.turnKey !== b.turnKey ||
    a.hasRunningTool !== b.hasRunningTool ||
    a.hasAny !== b.hasAny ||
    a.deliveries.length !== b.deliveries.length ||
    a.orchToolIndices.length !== b.orchToolIndices.length ||
    a.nativeToolIndices.length !== b.nativeToolIndices.length ||
    a.workerObservations.length !== b.workerObservations.length ||
    a.nativeObservations.length !== b.nativeObservations.length
  ) {
    return false
  }
  for (let i = 0; i < a.deliveries.length; i++) if (a.deliveries[i] !== b.deliveries[i]) return false
  for (let i = 0; i < a.orchToolIndices.length; i++) if (a.orchToolIndices[i] !== b.orchToolIndices[i]) return false
  for (let i = 0; i < a.nativeToolIndices.length; i++)
    if (a.nativeToolIndices[i] !== b.nativeToolIndices[i]) return false
  for (let i = 0; i < a.workerObservations.length; i++) {
    const wa = a.workerObservations[i]
    const wb = b.workerObservations[i]
    if (
      wa.workerId !== wb.workerId ||
      wa.status !== wb.status ||
      wa.source !== wb.source ||
      wa.label !== wb.label ||
      wa.provider !== wb.provider ||
      wa.error !== wb.error ||
      wa.hasOutcome !== wb.hasOutcome
    ) {
      return false
    }
  }
  for (let i = 0; i < a.nativeObservations.length; i++) {
    const na = a.nativeObservations[i]
    const nb = b.nativeObservations[i]
    if (
      na.callId !== nb.callId ||
      na.status !== nb.status ||
      na.summary !== nb.summary ||
      na.firstLine80 !== nb.firstLine80 ||
      na.explicitSubIds.length !== nb.explicitSubIds.length ||
      na.swarmHandles.length !== nb.swarmHandles.length
    ) {
      return false
    }
    for (let j = 0; j < na.explicitSubIds.length; j++) {
      if (na.explicitSubIds[j] !== nb.explicitSubIds[j]) return false
    }
    for (let j = 0; j < na.swarmHandles.length; j++) {
      if (na.swarmHandles[j] !== nb.swarmHandles[j]) return false
    }
  }
  return true
}

function normStr(s?: string): string {
  return (s ?? '').trim().toLowerCase()
}

function legacyDeliveryLabelKey(obs: Pick<WorkerObservation, 'label' | 'provider'>): string {
  const nLabel = normStr(obs.label)
  if (!nLabel) return ''
  return `${nLabel}\0${normStr(obs.provider)}`
}

function countLegacyDeliveryLabels(observations: readonly WorkerObservation[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const obs of observations) {
    if (obs.source !== 'delivery' || obs.workerId) continue
    const key = legacyDeliveryLabelKey(obs)
    if (!key) continue
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
}

function resolveLegacyWorkerUniquely(
  obs: Pick<WorkerObservation, 'label' | 'provider'>,
  children: readonly Agent[],
  legacyCounts?: ReadonlyMap<string, number>,
): Agent | undefined {
  const targetLabel = normStr(obs.label)
  if (!targetLabel) return undefined
  if (legacyCounts) {
    const key = legacyDeliveryLabelKey(obs)
    if (key && (legacyCounts.get(key) ?? 0) > 1) return undefined
  }
  const targetProv = normStr(obs.provider)
  const exact = children.filter(
    (c) => normStr(c.lineage?.label || c.title) === targetLabel && (!targetProv || normStr(c.provider) === targetProv),
  )
  if (exact.length === 1) return exact[0]
  if (exact.length > 1) return undefined
  if (targetLabel.length < 4) return undefined
  const prefix = children.filter(
    (c) =>
      normStr(c.lineage?.label || c.title).startsWith(targetLabel) &&
      (!targetProv || normStr(c.provider) === targetProv),
  )
  return prefix.length === 1 ? prefix[0] : undefined
}

export interface NativeToolMatchResult {
  matched: Subagent[]
  alreadyClaimed: boolean
}

function finalizeNativeCandidates(
  candidates: readonly Subagent[],
  claimedSubIds: ReadonlySet<string>,
): NativeToolMatchResult {
  const matched: Subagent[] = []
  const seen = new Set<string>()
  let alreadyClaimed = false
  for (const s of candidates) {
    if (seen.has(s.id)) continue
    seen.add(s.id)
    if (claimedSubIds.has(s.id)) {
      alreadyClaimed = true
    } else {
      matched.push(s)
    }
  }
  return { matched, alreadyClaimed }
}

export function resolveNativeToolMatchesDetailed(
  obs: NativeToolObservation,
  allSubs: readonly Subagent[],
  subById: ReadonlyMap<string, Subagent>,
  claimedSubIds: ReadonlySet<string>,
): NativeToolMatchResult {
  if (obs.explicitSubIds.length > 0) {
    const explicitCandidates: Subagent[] = []
    for (const id of obs.explicitSubIds) {
      const found = subById.get(id)
      if (found) explicitCandidates.push(found)
    }
    return finalizeNativeCandidates(explicitCandidates, claimedSubIds)
  }

  const structuralCandidates: Subagent[] = []
  if (obs.callId) {
    const direct = subById.get(obs.callId)
    if (direct) structuralCandidates.push(direct)
    const prefix = `${obs.callId}:`
    for (const s of allSubs) {
      if (s.id.startsWith(prefix)) structuralCandidates.push(s)
    }
  }
  if (obs.isSwarm && obs.swarmHandles.length > 0) {
    for (const s of allSubs) {
      if (s.swarm === true && obs.swarmHandles.includes(s.title.trim().toLowerCase())) {
        structuralCandidates.push(s)
      }
    }
  }
  if (structuralCandidates.length > 0) {
    return finalizeNativeCandidates(structuralCandidates, claimedSubIds)
  }

  const isCodexTool = obs.name === 'agent' && !obs.subAgentType
  if (isCodexTool && obs.firstLine80) {
    const byCodexLine = allSubs.filter((s) => s.title === obs.firstLine80)
    if (byCodexLine.length > 0) {
      return finalizeNativeCandidates(byCodexLine, claimedSubIds)
    }
  }

  if (obs.summary) {
    const allExact = allSubs.filter((s) => s.title === obs.summary)
    if (allExact.length > 0) {
      const unclaimed = allExact.filter((s) => !claimedSubIds.has(s.id))
      return unclaimed.length > 0
        ? { matched: [unclaimed[0]], alreadyClaimed: false }
        : { matched: [], alreadyClaimed: true }
    }
  }

  if (obs.firstLine80 && obs.firstLine80 !== obs.summary) {
    const byLine = allSubs.filter((s) => s.title === obs.firstLine80)
    if (byLine.length === 1) {
      return finalizeNativeCandidates(byLine, claimedSubIds)
    }
  }

  return { matched: [], alreadyClaimed: false }
}

export function resolveNativeToolMatches(
  obs: NativeToolObservation,
  allSubs: readonly Subagent[],
  subById: ReadonlyMap<string, Subagent>,
  claimedSubIds: Set<string>,
): Subagent[] {
  return resolveNativeToolMatchesDetailed(obs, allSubs, subById, claimedSubIds).matched
}

export interface TurnSubagentResolution {
  childKeys: Set<string>
  workerIds: Set<string>
  nativeIds: Set<string>
}

export function resolveTurnChildKeys(
  evidence: TurnSubagentEvidence,
  workers: readonly Agent[],
  subagents: readonly Subagent[],
): TurnSubagentResolution {
  const childKeys = new Set<string>()
  const workerIds = new Set<string>()
  const nativeIds = new Set<string>()
  const childrenById = new Map<string, Agent>()
  for (const w of workers) childrenById.set(w.id, w)
  const subById = new Map<string, Subagent>()
  for (const s of subagents) subById.set(s.id, s)

  const legacyCounts = countLegacyDeliveryLabels(evidence.workerObservations)
  for (const obs of evidence.workerObservations) {
    if (obs.workerId) {
      if (childrenById.has(obs.workerId)) {
        workerIds.add(obs.workerId)
        childKeys.add(`worker:${obs.workerId}`)
      }
    } else if (obs.source === 'delivery') {
      const legacy = resolveLegacyWorkerUniquely(obs, workers, legacyCounts)
      if (legacy) {
        workerIds.add(legacy.id)
        childKeys.add(`worker:${legacy.id}`)
      }
    }
  }

  const claimed = new Set<string>()
  for (const obs of evidence.nativeObservations) {
    const matches = resolveNativeToolMatches(obs, subagents, subById, claimed)
    for (const m of matches) {
      claimed.add(m.id)
      nativeIds.add(m.id)
      childKeys.add(`native:${m.id}`)
    }
  }

  return { childKeys, workerIds, nativeIds }
}

export type SubagentDockPhase = 'hidden' | 'active' | 'synthesizing' | 'settled'

export interface ConversationSubagentPlan {
  dock: SubagentDockModel
  phase: SubagentDockPhase
  suppressLastTurnSettled: boolean
  activeChildKeys: ReadonlySet<string>
  liveDockChildKeys: ReadonlySet<string>
  lastTurnChildKeys: ReadonlySet<string>
  waveKey: string
}

function workerUpdatedMs(child: UnifiedChild): number | undefined {
  if (child.kind !== 'worker') return undefined
  const raw = child.worker.updatedAt || child.worker.createdAt
  if (!raw) return undefined
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : undefined
}

function workerMatchesFallbackWave(
  child: UnifiedChild,
  activeWakeGroups: ReadonlySet<string>,
  turnFloorMs: number | undefined,
): boolean {
  if (child.kind !== 'worker') return false
  const ms = workerUpdatedMs(child)
  if (turnFloorMs !== undefined) {
    if (ms === undefined || ms < turnFloorMs) return false
  }
  const gid = child.worker.lineage?.wakeGroupId?.trim()
  if (gid && activeWakeGroups.has(gid)) return true
  return turnFloorMs !== undefined && ms !== undefined && ms >= turnFloorMs
}

export function projectConversationSubagents(
  parentId: string,
  parent: Agent | undefined,
  workers: readonly Agent[],
  subagents: readonly Subagent[],
  lastTurnEvidence: TurnSubagentEvidence,
  opts?: {
    sortOrder?: SubtaskSortOrder
    running?: boolean
    humanTurnStartAt?: string
  },
): ConversationSubagentPlan {
  const sortOrder = opts?.sortOrder ?? DEFAULT_SUBTASK_SORT_ORDER
  const summary = summarizeUnifiedChildren(parentId, parent, workers, subagents, sortOrder)
  const parentRunning = opts?.running ?? (!!parent && isRunning(parent))
  const waitingOnWorkers = !!parent && isWaitingOnWorkers(parent) && !parentRunning

  const activeChildKeys = new Set<string>()
  const activeWakeGroups = new Set<string>()
  for (const c of summary.all) {
    if (isChildActive(c)) {
      activeChildKeys.add(childKey(c))
      if (c.kind === 'worker') {
        const gid = c.worker.lineage?.wakeGroupId?.trim()
        if (gid) activeWakeGroups.add(gid)
      }
    }
  }

  const lastTurnResolved = resolveTurnChildKeys(lastTurnEvidence, workers, subagents)
  const lastTurnChildKeys = lastTurnResolved.childKeys
  let lastTurnHasActiveChild = false
  for (const key of lastTurnChildKeys) {
    if (activeChildKeys.has(key)) {
      lastTurnHasActiveChild = true
      break
    }
  }

  const hasExplicitLastTurnEvidence = lastTurnChildKeys.size > 0 || lastTurnEvidence.hasAny
  const hasAnyActive = activeChildKeys.size > 0
  const floorRaw = opts?.humanTurnStartAt || parent?.lastUserMessageAt
  const rawTurnFloor = floorRaw ? Date.parse(floorRaw) : NaN
  const turnFloorMs = Number.isFinite(rawTurnFloor) ? rawTurnFloor : undefined

  const lastTurnLive = parentRunning || waitingOnWorkers || lastTurnHasActiveChild || lastTurnEvidence.hasRunningTool

  const active: UnifiedChild[] = []
  const completed: UnifiedChild[] = []

  for (const c of summary.all) {
    const key = childKey(c)
    if (activeChildKeys.has(key)) {
      active.push(c)
    } else if (lastTurnLive && lastTurnChildKeys.has(key)) {
      active.push(c)
    } else if (
      hasAnyActive &&
      !hasExplicitLastTurnEvidence &&
      workerMatchesFallbackWave(c, activeWakeGroups, turnFloorMs)
    ) {
      active.push(c)
    } else {
      completed.push(c)
    }
  }

  const orderedCompleted = [...completed].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))

  let waitingChild: UnifiedChild | undefined
  let runningCount = 0
  let waitingCount = 0
  let doneInActiveCount = 0

  for (const c of active) {
    const life = childLifecycle(c)
    if (life === 'waiting') {
      waitingCount++
      if (!waitingChild) waitingChild = c
    } else if (life === 'running') {
      runningCount++
    } else {
      doneInActiveCount++
    }
  }

  const totalActiveCount = active.length
  const completedCount = completed.length
  const hasSubagents = totalActiveCount > 0 || completedCount > 0 || waitingOnWorkers

  let phase: SubagentDockPhase = 'hidden'
  if (runningCount > 0 || waitingCount > 0 || waitingOnWorkers) {
    phase = 'active'
  } else if (parentRunning && totalActiveCount > 0) {
    phase = 'synthesizing'
  } else if (hasSubagents) {
    phase = 'settled'
  }

  let crownMode: DockCrownMode = 'hidden'
  if (hasSubagents) {
    if (totalActiveCount >= 5) crownMode = 'fanout'
    else if (totalActiveCount === 1 && !waitingOnWorkers) crownMode = 'single'
    else if (totalActiveCount > 0 || waitingOnWorkers) crownMode = 'group'
    else crownMode = 'settled'
  }

  const liveDockChildKeys = new Set<string>(active.map(childKey))

  const suppressLastTurnSettled =
    (lastTurnLive && hasExplicitLastTurnEvidence) ||
    waitingOnWorkers ||
    lastTurnHasActiveChild ||
    lastTurnEvidence.hasRunningTool

  const waveKey = `${parentId}:${lastTurnEvidence.turnKey}:${phase === 'hidden' || phase === 'settled' ? 'idle' : 'live'}`

  return {
    dock: {
      active,
      completed: orderedCompleted,
      waitingChild,
      runningCount,
      waitingCount,
      doneInActiveCount,
      totalActiveCount,
      completedCount,
      waitingOnWorkers,
      crownMode,
      hasSubagents,
    },
    phase,
    suppressLastTurnSettled,
    activeChildKeys,
    liveDockChildKeys,
    lastTurnChildKeys,
    waveKey,
  }
}

export interface SettledTurnSubagentItem {
  key: string
  kind: 'worker' | 'native'
  childId?: string
  seq?: number
  status: 'completed' | 'failed' | 'interrupted' | 'canceled'
  title: string
  nameCtx: ChildNameFormatContext
  origin: ChildOrigin
  provider: string
  detail?: string
  additions?: number
  deletions?: number
  clickable: boolean
  firstSeenOrder: number
}

function normalizeTerminalStatus(raw?: string): 'completed' | 'failed' | 'interrupted' | 'canceled' {
  switch (raw?.trim().toLowerCase()) {
    case 'failed':
    case 'error':
      return 'failed'
    case 'interrupted':
      return 'interrupted'
    case 'canceled':
    case 'removed':
      return 'canceled'
    default:
      return 'completed'
  }
}

export function projectSettledTurnSubagents(params: {
  parentProvider: string
  items: readonly Item[]
  start: number
  end: number
  workers: readonly Agent[]
  subagents: readonly Subagent[]
  providers: readonly Provider[]
  activeChildKeys?: ReadonlySet<string>
  liveDockChildKeys?: ReadonlySet<string>
  lastTurnChildKeys?: ReadonlySet<string>
  isLastTurn?: boolean
  sortOrder?: SubtaskSortOrder
  fallbackLabel?: string
}): SettledTurnSubagentItem[] {
  const {
    parentProvider,
    items,
    start,
    end,
    workers,
    subagents,
    providers,
    activeChildKeys,
    liveDockChildKeys,
    lastTurnChildKeys,
    isLastTurn = false,
    sortOrder = DEFAULT_SUBTASK_SORT_ORDER,
    fallbackLabel = 'Sub-agent',
  } = params

  const evidence = collectTurnSubagentEvidence(items, start, start, end)
  const seqMap = indexUnifiedChildren(workers, subagents)
  const childrenById = new Map<string, Agent>()
  for (const w of workers) childrenById.set(w.id, w)
  const subById = new Map<string, Subagent>()
  for (const s of subagents) subById.set(s.id, s)
  const provLabelOf = (id: string) => providers.find((p) => p.id === id)?.label ?? id

  interface WorkerAcc {
    key: string
    workerId: string
    liveAgent?: Agent
    label: string
    provider: string
    model?: string
    role?: string
    snapshotStatus?: string
    snapshotDiff?: WorkerDiffStat
    snapshotError?: string
    hasSnapshotOutcome: boolean
    sawDeliveryOrNonSend: boolean
    fromTool: boolean
    fromDelivery: boolean
    firstSeenOrder: number
  }

  const workerAccs: WorkerAcc[] = []
  const byWorkerKey = new Map<string, number>()
  const legacyCounts = countLegacyDeliveryLabels(evidence.workerObservations)

  for (let i = 0; i < evidence.workerObservations.length; i++) {
    const obs = evidence.workerObservations[i]
    const liveAgent = obs.workerId
      ? childrenById.get(obs.workerId)
      : obs.source === 'delivery'
        ? resolveLegacyWorkerUniquely(obs, workers, legacyCounts)
        : undefined

    if (obs.source === 'tool' && obs.sourceAction === 'send' && !liveAgent) {
      continue
    }

    const dedupKey = obs.workerId
      ? `worker:${obs.workerId}`
      : liveAgent
        ? `worker:${liveAgent.id}`
        : `legacy:${obs.deliveryKey ?? i}`

    let existingIdx = byWorkerKey.get(dedupKey)
    if (existingIdx === undefined && !liveAgent) {
      const nLabel = normStr(obs.label)
      const nProv = normStr(obs.provider)
      if (nLabel && !obs.workerId && obs.source === 'delivery') {
        const matches: number[] = []
        for (let idx = 0; idx < workerAccs.length; idx++) {
          const a = workerAccs[idx]
          if (
            a.fromTool &&
            !a.fromDelivery &&
            normStr(a.label) === nLabel &&
            (!nProv || normStr(a.provider) === nProv)
          ) {
            matches.push(idx)
          }
        }
        if (matches.length === 1) existingIdx = matches[0]
      } else if (nLabel && obs.workerId && obs.source === 'tool') {
        const matches: number[] = []
        for (let idx = 0; idx < workerAccs.length; idx++) {
          const a = workerAccs[idx]
          if (
            !a.workerId &&
            a.fromDelivery &&
            !a.fromTool &&
            normStr(a.label) === nLabel &&
            (!nProv || normStr(a.provider) === nProv)
          ) {
            matches.push(idx)
          }
        }
        if (matches.length === 1) {
          existingIdx = matches[0]
          workerAccs[existingIdx].workerId = obs.workerId
          workerAccs[existingIdx].key = dedupKey
          byWorkerKey.set(dedupKey, existingIdx)
        }
      }
    }

    if (existingIdx !== undefined) {
      const prev = workerAccs[existingIdx]
      if (!prev.liveAgent && liveAgent) prev.liveAgent = liveAgent
      if (obs.label) prev.label = obs.label
      if (obs.provider) prev.provider = obs.provider
      if (obs.model) prev.model = obs.model
      if (obs.role) prev.role = obs.role
      if (obs.diffStat) prev.snapshotDiff = obs.diffStat
      if (obs.hasOutcome && obs.status) {
        prev.snapshotStatus = obs.status
        prev.hasSnapshotOutcome = true
        const normOut = normalizeTerminalStatus(obs.status)
        if (normOut === 'failed' || normOut === 'interrupted') {
          prev.snapshotError = obs.error ?? prev.snapshotError
        } else {
          prev.snapshotError = undefined
        }
      } else if (obs.error && !prev.snapshotError) {
        prev.snapshotError = obs.error
      }
      if (obs.source === 'delivery' || obs.sourceAction !== 'send') {
        prev.sawDeliveryOrNonSend = true
      }
      if (obs.source === 'tool') prev.fromTool = true
      if (obs.source === 'delivery') prev.fromDelivery = true
      continue
    }

    const acc: WorkerAcc = {
      key: dedupKey,
      workerId: obs.workerId || liveAgent?.id || '',
      liveAgent,
      label: obs.label || liveAgent?.lineage?.label || liveAgent?.title || '',
      provider: obs.provider || liveAgent?.provider || '',
      model: obs.model || liveAgent?.model,
      role: obs.role || liveAgent?.lineage?.role,
      snapshotStatus: obs.hasOutcome ? obs.status : undefined,
      snapshotDiff: obs.diffStat,
      snapshotError: obs.error,
      hasSnapshotOutcome: obs.hasOutcome,
      sawDeliveryOrNonSend: obs.source === 'delivery' || obs.sourceAction !== 'send',
      fromTool: obs.source === 'tool',
      fromDelivery: obs.source === 'delivery',
      firstSeenOrder: obs.index,
    }
    byWorkerKey.set(dedupKey, workerAccs.length)
    workerAccs.push(acc)
  }

  let laterWorkerIds: Set<string> | undefined
  const isReferencedLater = (workerId: string): boolean => {
    if (end >= items.length) return false
    if (!laterWorkerIds) {
      laterWorkerIds = new Set<string>()
      const laterEvidence = collectTurnSubagentEvidence(items, end, end, items.length)
      for (const obs of laterEvidence.workerObservations) {
        if (obs.workerId) laterWorkerIds.add(obs.workerId)
      }
    }
    return laterWorkerIds.has(workerId)
  }

  const out: SettledTurnSubagentItem[] = []
  for (const acc of workerAccs) {
    if (!acc.sawDeliveryOrNonSend && !acc.liveAgent) continue
    const liveAgent = acc.liveAgent
    const targetId = liveAgent?.id
    const wKey = targetId ? `worker:${targetId}` : ''
    const liveOut = liveAgent ? workerOutcome(liveAgent) : undefined
    const liveIsActive =
      (!!wKey && (activeChildKeys?.has(wKey) || liveDockChildKeys?.has(wKey))) ||
      liveOut === 'running' ||
      liveOut === 'waiting'
    if (!acc.hasSnapshotOutcome && liveIsActive) {
      continue
    }
    const effectiveRawStatus = acc.hasSnapshotOutcome ? acc.snapshotStatus : (liveOut ?? 'completed')
    const status = normalizeTerminalStatus(effectiveRawStatus)
    const reusedInLaterTurn =
      !isLastTurn &&
      !!targetId &&
      (!!activeChildKeys?.has(wKey) ||
        !!liveDockChildKeys?.has(wKey) ||
        !!lastTurnChildKeys?.has(wKey) ||
        isReferencedLater(targetId) ||
        (acc.hasSnapshotOutcome && liveOut !== undefined && normalizeTerminalStatus(liveOut) !== status))
    const allowLiveDetailFallback = !(acc.hasSnapshotOutcome && reusedInLaterTurn)
    const provId = acc.provider || liveAgent?.provider || ''
    const provName = provLabelOf(provId)
    const rawModel = acc.model || liveAgent?.model
    const modelText = rawModel ? cleanModelId(rawModel) : undefined
    const role = acc.role || liveAgent?.lineage?.role
    const origin = workerOrigin(
      {
        provider: provId,
        lineage: liveAgent?.lineage ?? (role ? { role } : undefined),
      },
      parentProvider,
    )
    const roleKey = workerRoleKey(role)
    const seq = targetId ? seqMap.get(wKey) : undefined
    const rawTitle = acc.label || liveAgent?.lineage?.label || liveAgent?.title || provName || fallbackLabel
    const diff = acc.snapshotDiff ?? (allowLiveDetailFallback ? liveAgent?.lineage?.diffStat : undefined)
    const detail =
      status === 'failed' || status === 'interrupted'
        ? acc.snapshotError || (allowLiveDetailFallback && liveAgent ? workerExecutionReason(liveAgent) : undefined)
        : undefined
    out.push({
      key: acc.key,
      kind: 'worker',
      childId: targetId,
      ...(seq !== undefined ? { seq } : {}),
      status,
      title: rawTitle,
      nameCtx: {
        ...(seq !== undefined ? { seq } : {}),
        roleKey,
        rawTitle,
        providerLabel: provName,
        modelLabel: modelText,
      },
      origin,
      provider: provId,
      detail,
      additions: diff?.additions,
      deletions: diff?.deletions,
      clickable: !!targetId,
      firstSeenOrder: acc.firstSeenOrder,
    })
  }

  const claimedSubs = new Set<string>()
  const claimedFallbackExplicitIds = new Set<string>()
  const parentProvName = provLabelOf(parentProvider)

  for (const obs of evidence.nativeObservations) {
    const resolved = resolveNativeToolMatchesDetailed(obs, subagents, subById, claimedSubs)
    if (resolved.matched.length > 0) {
      for (const matched of resolved.matched) {
        if (claimedSubs.has(matched.id)) continue
        claimedSubs.add(matched.id)
        const nKey = `native:${matched.id}`
        const nOut = nativeSubagentOutcome(matched)
        if (activeChildKeys?.has(nKey) || liveDockChildKeys?.has(nKey) || nOut === 'running' || nOut === 'waiting') {
          continue
        }
        const status = normalizeTerminalStatus(matched.status)
        const roleKey: ChildRoleKey = matched.swarm ? 'Swarm' : 'Native'
        const rawTitle = matched.title || obs.summary || obs.name || fallbackLabel
        const seq = seqMap.get(nKey)
        const modelText = matched.model ? cleanModelId(matched.model) : undefined
        const subtitle = nativeSubagentSubtitle(matched)
        out.push({
          key: nKey,
          kind: 'native',
          childId: matched.id,
          ...(seq !== undefined ? { seq } : {}),
          status,
          title: rawTitle,
          nameCtx: {
            ...(seq !== undefined ? { seq } : {}),
            roleKey,
            rawTitle,
            providerLabel: parentProvName,
            modelLabel: modelText,
          },
          origin: nativeOrigin(matched),
          provider: parentProvider,
          detail: subtitle || undefined,
          clickable: true,
          firstSeenOrder: obs.index,
        })
      }
      if (obs.explicitSubIds.length > 0) {
        const fallbackStatus = normalizeTerminalStatus(obs.status)
        const fallbackRoleKey: ChildRoleKey = obs.isSwarm ? 'Swarm' : 'Native'
        const fallbackRawTitle = obs.summary || obs.name || fallbackLabel
        for (const subId of obs.explicitSubIds) {
          if (subById.has(subId) || claimedSubs.has(subId) || claimedFallbackExplicitIds.has(subId)) continue
          claimedFallbackExplicitIds.add(subId)
          out.push({
            key: `native-fallback:${subId}`,
            kind: 'native',
            status: fallbackStatus,
            title: fallbackRawTitle,
            nameCtx: {
              roleKey: fallbackRoleKey,
              rawTitle: fallbackRawTitle,
              providerLabel: parentProvName,
            },
            origin: nativeOrigin({ swarm: obs.isSwarm }),
            provider: parentProvider,
            clickable: false,
            firstSeenOrder: obs.index,
          })
        }
      }
      continue
    }

    if (resolved.alreadyClaimed && obs.explicitSubIds.every((subId) => subById.has(subId))) {
      continue
    }

    const status = normalizeTerminalStatus(obs.status)
    const roleKey: ChildRoleKey = obs.isSwarm ? 'Swarm' : 'Native'
    const rawTitle = obs.summary || obs.name || fallbackLabel
    if (obs.explicitSubIds.length > 0) {
      for (const subId of obs.explicitSubIds) {
        if (subById.has(subId) || claimedSubs.has(subId) || claimedFallbackExplicitIds.has(subId)) continue
        claimedFallbackExplicitIds.add(subId)
        out.push({
          key: `native-fallback:${subId}`,
          kind: 'native',
          status,
          title: rawTitle,
          nameCtx: {
            roleKey,
            rawTitle,
            providerLabel: parentProvName,
          },
          origin: nativeOrigin({ swarm: obs.isSwarm }),
          provider: parentProvider,
          clickable: false,
          firstSeenOrder: obs.index,
        })
      }
      continue
    }
    out.push({
      key: `native-fallback:${obs.stableKey}`,
      kind: 'native',
      status,
      title: rawTitle,
      nameCtx: {
        roleKey,
        rawTitle,
        providerLabel: parentProvName,
      },
      origin: nativeOrigin({ swarm: obs.isSwarm }),
      provider: parentProvider,
      clickable: false,
      firstSeenOrder: obs.index,
    })
  }

  const dir = sortOrder === 'desc' ? -1 : 1
  out.sort((a, b) => {
    const aHas = a.seq !== undefined
    const bHas = b.seq !== undefined
    if (aHas !== bHas) return aHas ? -1 : 1
    if (aHas && bHas && a.seq !== b.seq) return (a.seq! - b.seq!) * dir
    return (a.firstSeenOrder - b.firstSeenOrder) * dir
  })

  return out
}
