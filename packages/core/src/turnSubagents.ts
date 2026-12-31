import type { Subagent } from './conversation'
import { cleanModelId } from './mentions'
import type { Agent, Provider } from './model'
import { orchBriefOf } from './orchTool'
import {
  type ChildNameFormatContext,
  type ChildOrigin,
  type ChildRoleKey,
  DEFAULT_SUBTASK_SORT_ORDER,
  type DockCrownMode,
  type SubagentDockModel,
  type SubtaskSortOrder,
  type UnifiedChild,
  childOutcome,
  indexUnifiedChildren,
  isChildWaiting,
  nativeAsChild,
  orderUnifiedChildren,
  workerAsChild,
  workerRoleKey,
} from './subagents'
import type { Item } from './timeline'

type Tool = Extract<Item, { kind: 'tool' }>
type Json = Record<string, unknown>

export type { DockCrownMode }

export type TurnSubagentKind = 'worker' | 'native'
export type TurnSubagentOrigin = 'worker' | 'review' | 'side' | 'compare' | 'standalone' | 'native' | 'swarm'
export type TurnSubagentStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'interrupted' | 'canceled'
export type SubagentDockPhase = 'hidden' | 'active' | 'synthesizing' | 'settled'
export type TurnSubagentsMergeMode = 'replace' | 'page' | 'older'

export interface TurnSubagent {
  key: string
  kind: TurnSubagentKind
  childId?: string
  seq?: number
  status: TurnSubagentStatus
  origin: TurnSubagentOrigin
  title: string
  provider: string
  model?: string
  role?: string
  agentRoleName?: string
  detail?: string
  additions?: number
  deletions?: number
  clickable: boolean
  firstSeenOrder: number
}

export interface TurnSubagentsGroup {
  turnKey: string
  startSeq: number
  endSeq: number
  hasRunningTool: boolean
  entries: TurnSubagent[]
}

export interface LiveSubagentsProjection {
  phase: SubagentDockPhase
  crownMode: DockCrownMode
  suppressLastTurnSettled: boolean
  waitingOnWorkers: boolean
  waveKey: string
  active: TurnSubagent[]
  completedKeys: string[]
  runningCount: number
  waitingCount: number
  doneInActiveCount: number
  totalActiveCount: number
  completedCount: number
  waitingChildKey?: string
}

export interface TurnSubagentsSnapshot {
  parentAgentId: string
  epoch: string
  revision: number
  live: LiveSubagentsProjection
  turns: Record<string, TurnSubagentsGroup>
}

export type ChildLifecycle = 'waiting' | 'running' | 'terminal'

export function childLifecycle(child: UnifiedChild): ChildLifecycle {
  if (isChildWaiting(child)) return 'waiting'
  const out = childOutcome(child)
  return out === 'running' || out === 'waiting' ? 'running' : 'terminal'
}

export const isChildActive = (child: UnifiedChild): boolean => childLifecycle(child) !== 'terminal'
export const isOrchToolCall = (item: Item): boolean => item.kind === 'tool' && orchBriefOf(item)?.docked === true
export const isOrchEvidenceTool = (item: Item): boolean =>
  item.kind === 'tool' && orchBriefOf(item)?.isEvidence === true
export const isCompletedOrchSettleTool = (item: Item): boolean =>
  item.kind === 'tool' && item.status === 'completed' && orchBriefOf(item)?.isSettle === true
export const isOrchToolFailed = (item: Tool): boolean =>
  item.status === 'failed' || orchBriefOf(item)?.isError === true || item.detail.outputIsError === true

export function isDockedSubagentToolItem(item: Item | undefined): boolean {
  if (item?.kind !== 'tool') return false
  if (item.detailType === 'sub_agent') return true
  if (isOrchToolFailed(item)) return false
  const brief = orchBriefOf(item)
  if (brief?.docked !== true) return false
  if (
    item.status === 'canceled' &&
    !(brief.workersCount && brief.workersCount > 0) &&
    !(Array.isArray(item.detail.orchWorkers) && item.detail.orchWorkers.length > 0)
  ) {
    return false
  }
  return true
}

const obj = (v: unknown): Json | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined
const str = (d: Json | undefined, k: string): string | undefined =>
  d && typeof d[k] === 'string' && d[k] ? (d[k] as string) : undefined
const nonNegNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
const oneOf = <T extends string>(v: unknown, allowed: ReadonlySet<T>, fallback: T): T =>
  typeof v === 'string' && allowed.has(v as T) ? (v as T) : fallback

const ORIGINS = new Set<TurnSubagentOrigin>(['worker', 'review', 'side', 'compare', 'standalone', 'native', 'swarm'])
const STATUSES = new Set<TurnSubagentStatus>(['running', 'waiting', 'completed', 'failed', 'interrupted', 'canceled'])
const PHASES = new Set<SubagentDockPhase>(['hidden', 'active', 'synthesizing', 'settled'])
const CROWN_MODES = new Set<DockCrownMode>(['hidden', 'settled', 'single', 'group', 'fanout'])
const ROLE_KEYS = new Set<ChildRoleKey>(['Task', 'Review', 'Side chat', 'Compare', 'Native', 'Swarm'])

const ORIGIN_INFO: Record<TurnSubagentOrigin, ChildOrigin> = {
  swarm: { nativeKind: 'swarm', badge: 'Swarm' },
  native: { nativeKind: 'subagent', badge: 'Native' },
  review: { badge: 'Review' },
  side: { badge: 'Side chat' },
  compare: { badge: 'Compare' },
  standalone: { badge: 'Standalone' },
  worker: {},
}

const ORIGIN_ROLE: Partial<Record<TurnSubagentOrigin, ChildRoleKey>> = {
  swarm: 'Swarm',
  native: 'Native',
  review: 'Review',
  side: 'Side chat',
  compare: 'Compare',
}

function turnSubagentOf(value: unknown): TurnSubagent | undefined {
  const raw = obj(value)
  const key = str(raw, 'key')
  const kind = raw?.kind === 'worker' || raw?.kind === 'native' ? raw.kind : undefined
  if (!raw || !key || !kind) return undefined
  const childId = str(raw, 'childId')
  const seq = nonNegNum(raw.seq)
  const model = str(raw, 'model')
  const role = str(raw, 'role')
  const agentRoleName = kind === 'worker' ? str(raw, 'agentRoleName')?.trim() : undefined
  const detail = str(raw, 'detail')
  const additions = nonNegNum(raw.additions)
  const deletions = nonNegNum(raw.deletions)
  return {
    key,
    kind,
    ...(childId !== undefined ? { childId } : {}),
    ...(seq !== undefined ? { seq } : {}),
    status: oneOf(raw.status, STATUSES, 'completed'),
    origin: oneOf(raw.origin, ORIGINS, kind === 'native' ? 'native' : 'worker'),
    title: typeof raw.title === 'string' ? raw.title : '',
    provider: typeof raw.provider === 'string' ? raw.provider : '',
    ...(model !== undefined ? { model } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(agentRoleName ? { agentRoleName } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(additions !== undefined ? { additions } : {}),
    ...(deletions !== undefined ? { deletions } : {}),
    clickable: raw.clickable === true,
    firstSeenOrder: nonNegNum(raw.firstSeenOrder) ?? 0,
  }
}

const turnSubagentListOf = (value: unknown): TurnSubagent[] =>
  Array.isArray(value) ? value.map(turnSubagentOf).filter((x): x is TurnSubagent => x !== undefined) : []

function liveProjectionOf(value: unknown): LiveSubagentsProjection | undefined {
  const raw = obj(value)
  if (!raw) return undefined
  const waitingChildKey = str(raw, 'waitingChildKey')
  return {
    phase: oneOf(raw.phase, PHASES, 'hidden'),
    crownMode: oneOf(raw.crownMode, CROWN_MODES, 'hidden'),
    suppressLastTurnSettled: raw.suppressLastTurnSettled === true,
    waitingOnWorkers: raw.waitingOnWorkers === true,
    waveKey: typeof raw.waveKey === 'string' ? raw.waveKey : '',
    active: turnSubagentListOf(raw.active),
    completedKeys: Array.isArray(raw.completedKeys)
      ? raw.completedKeys.filter((k): k is string => typeof k === 'string' && k.length > 0)
      : [],
    runningCount: nonNegNum(raw.runningCount) ?? 0,
    waitingCount: nonNegNum(raw.waitingCount) ?? 0,
    doneInActiveCount: nonNegNum(raw.doneInActiveCount) ?? 0,
    totalActiveCount: nonNegNum(raw.totalActiveCount) ?? 0,
    completedCount: nonNegNum(raw.completedCount) ?? 0,
    ...(waitingChildKey !== undefined ? { waitingChildKey } : {}),
  }
}

export function turnSubagentsSnapshotOf(value: unknown): TurnSubagentsSnapshot | undefined {
  const raw = obj(value)
  const parentAgentId = str(raw, 'parentAgentId')
  const revision = nonNegNum(raw?.revision)
  const live = liveProjectionOf(raw?.live)
  if (!raw || !parentAgentId || typeof raw.epoch !== 'string' || revision === undefined || !live) return undefined
  const turns: Record<string, TurnSubagentsGroup> = {}
  const rawTurns = obj(raw.turns)
  if (rawTurns) {
    for (const [key, groupVal] of Object.entries(rawTurns)) {
      const g = obj(groupVal)
      if (!g) continue
      turns[key] = {
        turnKey: str(g, 'turnKey') ?? key,
        startSeq: nonNegNum(g.startSeq) ?? 0,
        endSeq: nonNegNum(g.endSeq) ?? 0,
        hasRunningTool: g.hasRunningTool === true,
        entries: turnSubagentListOf(g.entries),
      }
    }
  }
  return { parentAgentId, epoch: raw.epoch, revision, live, turns }
}

function unionMissingTurns(
  preferred: Record<string, TurnSubagentsGroup>,
  fallback: Record<string, TurnSubagentsGroup>,
): Record<string, TurnSubagentsGroup> {
  for (const key of Object.keys(fallback)) {
    if (!(key in preferred)) return { ...fallback, ...preferred }
  }
  return preferred
}

export function mergeTurnSubagentsSnapshot(
  current: TurnSubagentsSnapshot | undefined,
  incoming: TurnSubagentsSnapshot | undefined,
  mode: TurnSubagentsMergeMode = 'replace',
): TurnSubagentsSnapshot | undefined {
  if (!incoming) return current
  if (!current) return incoming
  if (current.parentAgentId !== incoming.parentAgentId || current.epoch !== incoming.epoch) {
    return mode === 'older' ? current : incoming
  }
  if (mode === 'older') {
    const turns = unionMissingTurns(current.turns, incoming.turns)
    return turns === current.turns ? current : { ...current, turns }
  }
  if (incoming.revision < current.revision) return current
  return mode === 'page' ? { ...incoming, turns: { ...current.turns, ...incoming.turns } } : incoming
}

export function sameTurnSubagentEntries(a: readonly TurnSubagent[], b: readonly TurnSubagent[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (
      x !== y &&
      (x.key !== y.key ||
        x.kind !== y.kind ||
        x.childId !== y.childId ||
        x.seq !== y.seq ||
        x.status !== y.status ||
        x.origin !== y.origin ||
        x.title !== y.title ||
        x.provider !== y.provider ||
        x.model !== y.model ||
        x.role !== y.role ||
        x.agentRoleName !== y.agentRoleName ||
        x.detail !== y.detail ||
        x.additions !== y.additions ||
        x.deletions !== y.deletions ||
        x.clickable !== y.clickable ||
        x.firstSeenOrder !== y.firstSeenOrder)
    ) {
      return false
    }
  }
  return true
}

export function sortTurnSubagents(
  entries: readonly TurnSubagent[],
  sortOrder: SubtaskSortOrder = DEFAULT_SUBTASK_SORT_ORDER,
): TurnSubagent[] {
  const dir = sortOrder === 'desc' ? -1 : 1
  return [...entries].sort((a, b) => {
    const aHas = a.seq !== undefined
    const bHas = b.seq !== undefined
    if (aHas !== bHas) return aHas ? -1 : 1
    if (aHas && bHas && a.seq !== b.seq) return (a.seq! - b.seq!) * dir
    return (a.firstSeenOrder - b.firstSeenOrder) * dir
  })
}

export const turnSubagentToOrigin = (entry: Pick<TurnSubagent, 'origin'>): ChildOrigin => ORIGIN_INFO[entry.origin]

function turnSubagentRoleKey(entry: Pick<TurnSubagent, 'kind' | 'origin' | 'role'>): ChildRoleKey {
  if (entry.role && ROLE_KEYS.has(entry.role as ChildRoleKey)) return entry.role as ChildRoleKey
  return ORIGIN_ROLE[entry.origin] ?? (entry.kind === 'native' ? 'Native' : workerRoleKey(entry.role))
}

export function turnSubagentToNameCtx(
  entry: TurnSubagent,
  providers: readonly Provider[],
  fallbackLabel = 'Sub-agent',
): ChildNameFormatContext {
  const providerLabel = providers.find((p) => p.id === entry.provider)?.label ?? entry.provider
  const modelLabel = entry.model ? cleanModelId(entry.model) : undefined
  return {
    ...(entry.seq !== undefined ? { seq: entry.seq } : {}),
    roleKey: turnSubagentRoleKey(entry),
    agentRoleName: entry.agentRoleName,
    rawTitle: entry.title || providerLabel || fallbackLabel,
    ...(providerLabel ? { providerLabel } : {}),
    ...(modelLabel ? { modelLabel } : {}),
  }
}

const EMPTY_DOCK: SubagentDockModel = {
  active: [],
  completed: [],
  waitingChild: undefined,
  runningCount: 0,
  waitingCount: 0,
  doneInActiveCount: 0,
  totalActiveCount: 0,
  completedCount: 0,
  waitingOnWorkers: false,
  crownMode: 'hidden',
  hasSubagents: false,
}

export function hydrateLiveSubagentDock(
  live: LiveSubagentsProjection | undefined,
  parentId: string,
  parentProvider: string,
  workers: readonly Agent[],
  subagents: readonly Subagent[],
  sortOrder: SubtaskSortOrder = DEFAULT_SUBTASK_SORT_ORDER,
): SubagentDockModel {
  if (!live) return EMPTY_DOCK
  const workerById = new Map(workers.map((w) => [w.id, w]))
  const subById = new Map(subagents.map((s) => [s.id, s]))
  const seqMap = indexUnifiedChildren(workers, subagents)

  const hydrateKey = (key: string): UnifiedChild | undefined => {
    if (key.startsWith('w:')) {
      const w = workerById.get(key.slice(2))
      return w ? workerAsChild(parentId, w, seqMap.get(`worker:${w.id}`)) : undefined
    }
    if (key.startsWith('n:')) {
      const s = subById.get(key.slice(2))
      return s ? nativeAsChild(parentId, s, parentProvider, seqMap.get(`native:${s.id}`)) : undefined
    }
    return undefined
  }

  const rawActive: UnifiedChild[] = []
  const activeByKey = new Map<string, UnifiedChild>()
  for (const entry of live.active) {
    const id = entry.childId ?? (entry.key.startsWith('w:') || entry.key.startsWith('n:') ? entry.key.slice(2) : '')
    const child =
      entry.kind === 'worker'
        ? (() => {
            const w = id ? workerById.get(id) : undefined
            return w ? workerAsChild(parentId, w, entry.seq ?? seqMap.get(`worker:${w.id}`)) : undefined
          })()
        : (() => {
            const s = id ? subById.get(id) : undefined
            return s
              ? nativeAsChild(parentId, s, entry.provider || parentProvider, entry.seq ?? seqMap.get(`native:${s.id}`))
              : undefined
          })()
    if (!child) continue
    rawActive.push(child)
    activeByKey.set(entry.key, child)
    activeByKey.set(`${entry.kind === 'worker' ? 'w' : 'n'}:${child.id}`, child)
  }

  const active = orderUnifiedChildren(rawActive, sortOrder)
  const completed = live.completedKeys
    .map(hydrateKey)
    .filter((c): c is UnifiedChild => c !== undefined)
    .sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))
  const waitingChild = live.waitingChildKey
    ? (activeByKey.get(live.waitingChildKey) ?? hydrateKey(live.waitingChildKey))
    : undefined

  const hydratedAll = active.length === live.active.length
  const totalActiveCount = hydratedAll ? live.totalActiveCount : active.length
  const completedCount = live.completedCount
  const hasSubagents = totalActiveCount > 0 || completedCount > 0 || live.waitingOnWorkers
  let runningCount = live.runningCount
  let waitingCount = live.waitingCount
  let doneInActiveCount = live.doneInActiveCount
  if (!hydratedAll && !(active.length === 0 && live.waitingOnWorkers)) {
    runningCount = 0
    waitingCount = 0
    doneInActiveCount = 0
    for (const c of active) {
      const lc = childLifecycle(c)
      if (lc === 'waiting') waitingCount++
      else if (lc === 'running') runningCount++
      else doneInActiveCount++
    }
  }
  const crownMode: DockCrownMode = hydratedAll
    ? live.crownMode
    : totalActiveCount >= 5
      ? 'fanout'
      : totalActiveCount === 1 && !live.waitingOnWorkers
        ? 'single'
        : totalActiveCount > 0 || live.waitingOnWorkers
          ? 'group'
          : completedCount > 0
            ? 'settled'
            : 'hidden'

  return {
    active,
    completed,
    waitingChild,
    runningCount,
    waitingCount,
    doneInActiveCount,
    totalActiveCount,
    completedCount,
    waitingOnWorkers: live.waitingOnWorkers,
    crownMode,
    hasSubagents,
  }
}
