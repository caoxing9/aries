// What the island at the notch shows, worked out from the agents as the
// phone's Live Activity is: the conversations that wait for you, run,
// failed or ended unread, most pressing first (`./island.ts` sends it).

import { type Agent, isRunning, isSupervisedWorker, type Provider, providerFamily } from '@aries/core/model'
import type { IslandRow, IslandStage, IslandState } from '../../../shared/island'

/** How many rows it carries at most. */
const MOST = 5

const ORDER: Record<IslandStage, number> = { waiting: 0, question: 0, running: 1, failed: 2, done: 3 }

const time = (iso: string | undefined): number => (iso ? Date.parse(iso) || 0 : 0)

export function islandRowOf(agent: Agent, providers: readonly Provider[]): IslandRow | null {
  if (agent.archived || isSupervisedWorker(agent)) return null
  const base = {
    id: agent.id,
    title: agent.title || 'Untitled',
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
      // A question's answer is chosen in the conversation; an approval, here.
      ...(question ? {} : { permissionId: pending.id }),
    }
  }
  if (isRunning(agent)) return { ...base, stage: 'running', detail: '', at: time(agent.lastUserMessageAt) || base.at }
  if (agent.status === 'error' && agent.requiresAttention) {
    return { ...base, stage: 'failed', detail: agent.attentionReason ?? '' }
  }
  if (agent.requiresAttention) return { ...base, stage: 'done', detail: '' }
  return null
}

/** Every row it could show, most pressing first. */
export function islandRowsOf(agents: Record<string, Agent>, providers: readonly Provider[]): IslandRow[] {
  return Object.values(agents)
    .map((a) => islandRowOf(a, providers))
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
    done: count('done', 'failed'),
    zh,
    bump: 0,
    usage: [],
  }
}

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
