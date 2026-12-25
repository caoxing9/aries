import { type Subagent, sortSubagents } from './conversation'
import {
  type Agent,
  groupWorkersByPhase,
  isRunning,
  isWorkerActionableForApply,
  type WorkerOutcome,
  workerOutcome,
  workerUrgencyRank,
} from './model'
import { conversationTitle } from './sidebar'

export type ChildKind = 'worker' | 'native'

export type NativeCapabilityKind = 'subagent' | 'swarm' | 'workflow'

export interface ChildOrigin {
  nativeKind?: NativeCapabilityKind
  badge?: string
}

export function nativeOrigin(sub: Pick<Subagent, 'swarm'>): ChildOrigin {
  return sub.swarm ? { nativeKind: 'swarm', badge: 'Swarm' } : { nativeKind: 'subagent', badge: 'Native' }
}

export function workerOrigin(worker: Pick<Agent, 'provider' | 'lineage'>, parentProvider?: string): ChildOrigin {
  const role = worker.lineage?.role
  if (role === 'side') return { badge: 'Side chat' }
  if (role === 'reviewer') return { badge: 'Review' }
  if (role === 'compare') return { badge: 'Compare' }
  if (parentProvider && worker.provider === parentProvider) return { badge: 'Standalone' }
  return {}
}

export function childOrigin(child: UnifiedChild, parentProvider?: string): ChildOrigin {
  if (child.kind === 'native') return nativeOrigin(child.subagent)
  return workerOrigin(child.worker, parentProvider)
}

export type ChildRef = {
  kind: ChildKind
  parentId: string
  id: string
}

export type UnifiedChild =
  | {
      kind: 'worker'
      id: string
      parentId: string
      worker: Agent
      provider: string
    }
  | {
      kind: 'native'
      id: string
      parentId: string
      subagent: Subagent
      provider: string
    }

export const childKey = (child: Pick<UnifiedChild, 'kind' | 'id'>): string => `${child.kind}:${child.id}`

export const sameChildRef = (a: ChildRef | null | undefined, b: ChildRef | null | undefined): boolean =>
  !!a && !!b && a.kind === b.kind && a.parentId === b.parentId && a.id === b.id

export function nativeSubagentOutcome(sub: Subagent): WorkerOutcome {
  switch (sub.status) {
    case 'running':
      return 'running'
    case 'failed':
      return 'failed'
    case 'canceled':
      return 'canceled'
    default:
      return 'completed'
  }
}

export function childOutcome(child: UnifiedChild): WorkerOutcome {
  return child.kind === 'worker' ? workerOutcome(child.worker) : nativeSubagentOutcome(child.subagent)
}

export function isChildRunning(child: UnifiedChild): boolean {
  return child.kind === 'worker' ? isRunning(child.worker) : child.subagent.status === 'running'
}

export function isChildWaiting(child: UnifiedChild): boolean {
  return child.kind === 'worker' && child.worker.pending.length > 0
}

export function isChildLiveOrActionable(child: UnifiedChild, parent?: Agent): boolean {
  if (child.kind === 'worker') {
    return (
      isRunning(child.worker) || child.worker.pending.length > 0 || isWorkerActionableForApply(child.worker, parent)
    )
  }
  return child.subagent.status === 'running'
}

export function childUrgencyRank(child: UnifiedChild, parent?: Agent): number {
  if (child.kind === 'worker') return workerUrgencyRank(child.worker, parent)
  const out = nativeSubagentOutcome(child.subagent)
  if (out === 'running') return 1
  if (out === 'failed') return 2
  return 5
}

export function childTitle(child: UnifiedChild): string {
  if (child.kind === 'worker') return child.worker.lineage?.label || conversationTitle(child.worker)
  return child.subagent.title
}

export function nativeSubagentSubtitle(sub: Subagent): string {
  const raw = sub.swarm ? sub.subtitle.replace(/^swarm\s*·?\s*/i, '').trim() : sub.subtitle.trim()
  return raw && raw !== sub.title ? raw : ''
}

export function childDotStatus(child: UnifiedChild): 'running' | 'needs-you' | 'failed' | 'done' | '' {
  const out = childOutcome(child)
  if (out === 'waiting' || out === 'interrupted') return 'needs-you'
  if (out === 'running') return 'running'
  if (out === 'failed') return 'failed'
  if (out === 'canceled') return ''
  return 'done'
}

export function workerAsChild(parentId: string, worker: Agent): UnifiedChild {
  return { kind: 'worker', id: worker.id, parentId, worker, provider: worker.provider }
}

export function nativeAsChild(parentId: string, subagent: Subagent, parentProvider: string): UnifiedChild {
  return { kind: 'native', id: subagent.id, parentId, subagent, provider: parentProvider }
}

export function mergeUnifiedChildren(
  parentId: string,
  parent: Agent | undefined,
  workers: readonly Agent[],
  subagents: readonly Subagent[],
): UnifiedChild[] {
  const parentProvider = parent?.provider ?? ''
  const combined: UnifiedChild[] = [
    ...workers.map((w) => workerAsChild(parentId, w)),
    ...sortSubagents([...subagents]).map((s) => nativeAsChild(parentId, s, parentProvider)),
  ]
  return combined
    .map((item, idx) => ({ item, idx, rank: childUrgencyRank(item, parent) }))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((x) => x.item)
}

export function unifiedSiblingsForPanel(
  parentId: string,
  parent: Agent | undefined,
  workers: readonly Agent[],
  subagents: readonly Subagent[],
  selected: ChildRef | null,
): UnifiedChild[] {
  const parentProvider = parent?.provider ?? ''
  const orderedSubs = sortSubagents([...subagents])

  let scopedWorkers: Agent[]
  if (workers.length <= 4) {
    scopedWorkers = [...workers].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  } else {
    const phases = groupWorkersByPhase(workers, parent)
    const activePhase =
      selected?.kind === 'worker'
        ? phases.find((p) => p.workers.some((w) => w.id === selected.id))
        : (phases.find((p) => p.running) ?? phases[phases.length - 1])
    const keep = new Map<string, Agent>()
    for (const w of activePhase?.workers ?? []) keep.set(w.id, w)
    for (const w of workers) {
      if (isRunning(w) || w.pending.length > 0) keep.set(w.id, w)
    }
    scopedWorkers = [...keep.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  let scopedSubs: Subagent[]
  if (orderedSubs.length <= 8) {
    scopedSubs = orderedSubs
  } else {
    const selectedSub = selected?.kind === 'native' ? orderedSubs.find((s) => s.id === selected.id) : undefined
    const keep = new Map<string, Subagent>()
    for (const s of orderedSubs) {
      if (s.status === 'running' || (selectedSub && (s.id === selectedSub.id || (selectedSub.swarm && s.swarm)))) {
        keep.set(s.id, s)
      }
    }
    for (const s of orderedSubs.slice(-4)) keep.set(s.id, s)
    scopedSubs = orderedSubs.filter((s) => keep.has(s.id))
  }

  return [
    ...scopedWorkers.map((w) => workerAsChild(parentId, w)),
    ...scopedSubs.map((s) => nativeAsChild(parentId, s, parentProvider)),
  ]
}

export interface UnifiedChildrenSummary {
  all: UnifiedChild[]
  liveOrActionable: UnifiedChild[]
  totalCount: number
  runningCount: number
  waitingCount: number
  actionableCount: number
  failedCount: number
  interruptedCount: number
  canceledCount: number
  completedCount: number
  participantProviders: string[]
  featured?: UnifiedChild
}

export function resolvePanelSelectedChild(
  parentId: string,
  parent: Agent | undefined,
  workers: readonly Agent[],
  subagents: readonly Subagent[],
  openWorker: { parentId: string; workerId: string } | null | undefined,
  openSub: { parentId: string; id: string } | null | undefined,
): ChildRef | null {
  if (openSub && openSub.parentId === parentId && subagents.some((x) => x.id === openSub.id)) {
    return { kind: 'native', parentId, id: openSub.id }
  }
  if (
    openWorker &&
    openWorker.parentId === parentId &&
    workers.some((w) => w.id === openWorker.workerId && !w.archived)
  ) {
    return { kind: 'worker', parentId, id: openWorker.workerId }
  }
  const first = mergeUnifiedChildren(parentId, parent, workers, subagents)[0]
  return first ? { kind: first.kind, parentId, id: first.id } : null
}

export function summarizeUnifiedChildren(
  parentId: string,
  parent: Agent | undefined,
  workers: readonly Agent[],
  subagents: readonly Subagent[],
): UnifiedChildrenSummary {
  const all = mergeUnifiedChildren(parentId, parent, workers, subagents)
  const liveOrActionable = all.filter((c) => isChildLiveOrActionable(c, parent))
  let runningCount = 0
  let waitingCount = 0
  let actionableCount = 0
  let failedCount = 0
  let interruptedCount = 0
  let canceledCount = 0
  let completedCount = 0

  for (const c of all) {
    const out = childOutcome(c)
    if (out === 'waiting') waitingCount++
    else if (out === 'running') runningCount++
    else if (out === 'failed') failedCount++
    else if (out === 'interrupted') interruptedCount++
    else if (out === 'canceled') canceledCount++
    else {
      completedCount++
      if (c.kind === 'worker' && isWorkerActionableForApply(c.worker, parent)) actionableCount++
    }
  }

  const providerSource = liveOrActionable.length > 0 ? liveOrActionable : all
  const seen = new Set<string>()
  const participantProviders: string[] = []
  for (const c of providerSource) {
    if (c.provider && !seen.has(c.provider)) {
      seen.add(c.provider)
      participantProviders.push(c.provider)
    }
  }

  return {
    all,
    liveOrActionable,
    totalCount: all.length,
    runningCount,
    waitingCount,
    actionableCount,
    failedCount,
    interruptedCount,
    canceledCount,
    completedCount,
    participantProviders,
    featured: all[0],
  }
}
