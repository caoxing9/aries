import { MAX_CONSECUTIVE_WORKER_FAILURES } from '@aries/core/attention'
import { type Agent, isMuted, isRunning, isSupervisedWorker, type Provider, providerFamily } from '@aries/core/model'
import { isZh, t, tf } from '@/i18n'
import { chatTime } from '@aries/core/text'
import { isLentAsk } from '@/lib/appClient'
import type { IslandRow, IslandStage, IslandState } from '../../../shared/island'

const MOST = 5

const ORDER: Record<IslandStage, number> = { waiting: 0, question: 0, running: 1, failed: 2, limited: 3, done: 4 }

const time = (iso: string | undefined): number => (iso ? Date.parse(iso) || 0 : 0)

const activeSubtreeCache = new WeakMap<Record<string, Agent>, Set<string>>()

function activeNotifyingParentsOf(agents: Record<string, Agent>): Set<string> {
  const cached = activeSubtreeCache.get(agents)
  if (cached) return cached
  const parentsOf = new Map<string, string[]>()
  const queue: string[] = []
  for (const child of Object.values(agents)) {
    if (child.archived || child.lineage?.role === 'handoff') continue
    if (!isSupervisedWorker(child)) continue
    if (child.lineage?.notifyParent === false) continue
    const p1 = child.parentId
    const p2 = child.lineage?.parentAgentId
    const parents: string[] = []
    if (p1) parents.push(p1)
    if (p2 && p2 !== p1) parents.push(p2)
    if (parents.length === 0) continue
    parentsOf.set(child.id, parents)
    if (isRunning(child)) queue.push(child.id)
  }
  const active = new Set<string>()
  let head = 0
  while (head < queue.length) {
    const cur = queue[head++]
    const parents = parentsOf.get(cur)
    if (!parents) continue
    for (const parentId of parents) {
      if (active.has(parentId)) continue
      active.add(parentId)
      if (parentsOf.has(parentId)) queue.push(parentId)
    }
  }
  activeSubtreeCache.set(agents, active)
  return active
}

function isWaitingOnWorkers(agent: Agent, agents?: Record<string, Agent>, activeParents?: Set<string>): boolean {
  if ((agent.waitingOnWorkers ?? 0) > 0) return true
  if (activeParents) return activeParents.has(agent.id)
  if (!agents) return false
  return activeNotifyingParentsOf(agents).has(agent.id)
}

export function islandRowOf(
  agent: Agent,
  providers: readonly Provider[],
  agents?: Record<string, Agent>,
  activeParents?: Set<string>,
): IslandRow | null {
  if (agent.archived) return null
  const supervised = isSupervisedWorker(agent)
  const title = (supervised ? agent.lineage?.label : undefined) || agent.title || 'Untitled'
  const base = {
    id: agent.id,
    title,
    provider: providerFamily(agent.provider, providers),
    at: time(agent.updatedAt) || Date.now(),
  }
  const pending = agent.pending[0]
  if (pending) {
    const question = pending.kind === 'question'
    return {
      ...base,
      stage: question ? 'question' : 'waiting',
      detail: pending.description || pending.title,
      ...(question || isLentAsk(pending.id) ? {} : { permissionId: pending.id }),
    }
  }
  if (supervised) {
    if (agent.lineage?.notifyParent !== false) return null
    if (isRunning(agent)) return { ...base, stage: 'running', detail: '', at: time(agent.lastUserMessageAt) || base.at }
    if (agent.status === 'error' && agent.requiresAttention) {
      return { ...base, stage: 'failed', detail: agent.lastError ?? '' }
    }
    if (agent.requiresAttention) return { ...base, stage: 'done', detail: '' }
    return null
  }
  if (isRunning(agent)) return { ...base, stage: 'running', detail: '', at: time(agent.lastUserMessageAt) || base.at }
  if (agent.continueAt) {
    const detail = tf('Continues by itself at {}', chatTime(agent.continueAt, undefined, isZh()))
    return { ...base, stage: 'limited', detail, at: time(agent.continueAt) }
  }
  const breakerTripped = (agent.consecutiveWorkerFailures ?? 0) >= MAX_CONSECUTIVE_WORKER_FAILURES
  if ((agent.status === 'error' || breakerTripped) && agent.requiresAttention) {
    const detail = breakerTripped
      ? t('Worker circuit breaker paused automatic wakeups after repeated failures')
      : (agent.lastError ?? '')
    return { ...base, stage: 'failed', detail }
  }
  if (isWaitingOnWorkers(agent, agents, activeParents)) {
    return { ...base, stage: 'running', detail: '', at: time(agent.lastUserMessageAt) || base.at }
  }
  if (agent.requiresAttention) return { ...base, stage: 'done', detail: '' }
  return null
}

export function islandRowsOf(agents: Record<string, Agent>, providers: readonly Provider[]): IslandRow[] {
  const activeParents = activeNotifyingParentsOf(agents)
  const rows: IslandRow[] = []
  for (const agent of Object.values(agents)) {
    const row = islandRowOf(agent, providers, agents, activeParents)
    if (row !== null) rows.push(row)
  }
  return rows.sort((a, b) => ORDER[a.stage] - ORDER[b.stage] || b.at - a.at)
}

export function islandStateOf(
  agents: Record<string, Agent>,
  providers: readonly Provider[],
  zh: boolean,
  all = islandRowsOf(agents, providers),
): IslandState {
  let waiting = 0
  let running = 0
  let failed = 0
  let limited = 0
  let done = 0
  for (const r of all) {
    if (r.stage === 'waiting' || r.stage === 'question') waiting += 1
    else if (r.stage === 'running') running += 1
    else if (r.stage === 'failed') failed += 1
    else if (r.stage === 'limited') limited += 1
    else if (r.stage === 'done') done += 1
  }
  return {
    rows: all.slice(0, MOST),
    waiting,
    running,
    failed,
    limited,
    done,
    zh,
    bump: 0,
    usage: [],
  }
}

export const heardRows = (rows: IslandRow[], agents: Record<string, Agent>): IslandRow[] =>
  rows.filter(
    (r) => ['waiting', 'question', 'failed'].includes(r.stage) || !agents[r.id] || !isMuted(agents[r.id], agents),
  )

export type IslandSound = 'attention' | 'done' | 'failed'

export function islandSound(before: IslandRow[] | null, after: IslandRow[]): IslandSound | null {
  if (!before) return null
  const was = new Map(before.map((r) => [r.id, r.stage]))
  let heard: IslandSound | null = null
  for (const row of after) {
    const stage = was.get(row.id)
    if (stage === row.stage) continue
    if (row.stage === 'waiting' || row.stage === 'question') return 'attention'
    const ended = stage === 'running' || stage === 'waiting' || stage === 'question'
    if (row.stage === 'failed' && ended) heard = 'failed'
    else if (row.stage === 'done' && ended && heard !== 'failed') heard = 'done'
  }
  return heard
}
