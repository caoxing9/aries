// What the island at the notch shows, worked out from the agents as the
// phone's Live Activity is: the conversations that wait for you, run,
// failed, wait for the usage limit to lift or ended unread, most pressing
// first (`./island.ts` sends it).

import { MAX_CONSECUTIVE_WORKER_FAILURES } from '@aries/core/attention'
import { type Agent, isMuted, isRunning, isSupervisedWorker, type Provider, providerFamily } from '@aries/core/model'
import { isZh, t, tf } from '@/i18n'
import { chatTime } from '@aries/core/text'
import { isLentAsk } from '@/lib/appClient'
import type { IslandRow, IslandStage, IslandState } from '../../../shared/island'

/** How many rows it carries at most. */
const MOST = 5

const ORDER: Record<IslandStage, number> = { waiting: 0, question: 0, running: 1, failed: 2, limited: 3, done: 4 }

const time = (iso: string | undefined): number => (iso ? Date.parse(iso) || 0 : 0)

/**
 * Mirrors service `has_active_notifying_subtree`: walks only uninterrupted chains
 * of supervised notifying workers (`notifyParent !== false`), stopping at any
 * non-notifying boundary (`notifyParent === false`) so workers reporting to a
 * paused/review branch never hold the top-level root falsely in `running`.
 */
function hasActiveNotifyingSubtree(agents: Record<string, Agent>, parentId: string): boolean {
  const all = Object.values(agents)
  const visited = new Set<string>([parentId])
  const queue: string[] = [parentId]
  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const child of all) {
      if (child.archived || visited.has(child.id) || child.lineage?.role === 'handoff') continue
      if (child.parentId !== cur && child.lineage?.parentAgentId !== cur) continue
      if (!isSupervisedWorker(child)) continue
      if (child.lineage?.notifyParent === false) continue
      if (isRunning(child)) return true
      visited.add(child.id)
      queue.push(child.id)
    }
  }
  return false
}

function isWaitingOnWorkers(agent: Agent, agents?: Record<string, Agent>): boolean {
  if ((agent.waitingOnWorkers ?? 0) > 0) return true
  if (!agents) return false
  return hasActiveNotifyingSubtree(agents, agent.id)
}

export function islandRowOf(
  agent: Agent,
  providers: readonly Provider[],
  agents?: Record<string, Agent>,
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
      // A question's answer is chosen in the conversation; an approval, here,
      // but for another computer's agent's, whose command is read whole first.
      ...(question || isLentAsk(pending.id) ? {} : { permissionId: pending.id }),
    }
  }
  // Supervised workers without pending approvals only surface when non-notifying
  // (e.g. Review or "Pause for my review"); notifying workers stay rolled up under
  // their parent so the island mirrors mobile Live Activity without flicker.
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
  // Stopped by the usage limit, it goes on by itself: not a failure, and shown, read or not, until it does.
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
  if (isWaitingOnWorkers(agent, agents)) {
    return { ...base, stage: 'running', detail: '', at: time(agent.lastUserMessageAt) || base.at }
  }
  if (agent.requiresAttention) return { ...base, stage: 'done', detail: '' }
  return null
}

/** Every row it could show, most pressing first. */
export function islandRowsOf(agents: Record<string, Agent>, providers: readonly Provider[]): IslandRow[] {
  return Object.values(agents)
    .map((a) => islandRowOf(a, providers, agents))
    .filter((r): r is IslandRow => r !== null)
    .sort((a, b) => ORDER[a.stage] - ORDER[b.stage] || b.at - a.at)
}

export function islandStateOf(
  agents: Record<string, Agent>,
  providers: readonly Provider[],
  zh: boolean,
  all = islandRowsOf(agents, providers),
): IslandState {
  const count = (...stages: IslandStage[]) => all.filter((r) => stages.includes(r.stage)).length
  return {
    rows: all.slice(0, MOST),
    waiting: count('waiting', 'question'),
    running: count('running'),
    failed: count('failed'),
    limited: count('limited'),
    done: count('done'),
    zh,
    bump: 0,
    usage: [],
  }
}

/** The rows that may bounce the island or sound: a muted conversation's only when it asks for something or failed. */
export const heardRows = (rows: IslandRow[], agents: Record<string, Agent>): IslandRow[] =>
  rows.filter(
    (r) => ['waiting', 'question', 'failed'].includes(r.stage) || !agents[r.id] || !isMuted(agents[r.id], agents),
  )

export type IslandSound = 'attention' | 'done' | 'failed'

/**
 * What is heard as the rows go from `before` to `after` (all of them, not
 * only those shown): an approval or a question newly waiting before all;
 * else a turn failed; else one ended. Nothing for the first rows heard (a
 * start, a reconnect), nor for a conversation only newly read.
 */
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
