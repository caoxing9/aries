// What is worth telling someone who is not looking: an agent that finished
// (or failed, or met the plan's usage limit) its turn, or one that asks for
// something (a permission, a plan to approve, a question). Found by
// comparing the agents before and after a change, so it does not matter
// which event brought it.

import { t, tf } from './i18n'
import {
  type Agent,
  folderName,
  isMuted,
  isSupervisedWorker,
  isWorkerActionableForApply,
  MAX_CONSECUTIVE_WORKER_FAILURES,
  type Permission,
  type Project,
  type Workspace,
} from './model'
import { chatTime } from './text'

export type Alert =
  /** `limited`: the plan's usage limit stopped it, and it goes on by itself (`continueAt`). */
  | { kind: 'finished' | 'failed' | 'limited'; agent: Agent }
  | { kind: 'needs-you'; agent: Agent; permission: Permission }

const working = (status: string) => status === 'running' || status === 'initializing'

/**
 * The alerts between two sets of agents. Agents seen for the first time
 * (the first load, one just made) say nothing; sub-agents and archived ones
 * neither: their parent speaks for them. A muted conversation's only when
 * it asks for something or failed.
 */
export function alertsBetween(before: Record<string, Agent>, after: Record<string, Agent>): Alert[] {
  const alerts: Alert[] = []
  for (const agent of Object.values(after)) {
    const was = before[agent.id]
    if (!was || was === agent || agent.archived) continue
    const asked = new Set(was.pending.map((p) => p.id))
    const permission = agent.pending.find((p) => !asked.has(p.id))
    if (permission) {
      // Workers waiting on user approval/questions ALWAYS alert even when supervised.
      alerts.push({ kind: 'needs-you', agent, permission })
    } else if (!isSupervisedWorker(agent) && working(was.status) && !working(agent.status) && !agent.pending.length) {
      const failed = agent.status === 'error' && !agent.continueAt
      if (!failed && isMuted(agent, after)) continue
      if (agent.status === 'error') alerts.push({ kind: failed ? 'failed' : 'limited', agent })
      else if (agent.status === 'idle') alerts.push({ kind: 'finished', agent })
    }
  }
  return alerts
}

/** The notification's words for an alert, in the app's language. */
export function notificationText(alert: Alert, workspaceName?: string): { title: string; body: string } {
  const title = alert.agent.title
  const where = workspaceName ? ` · ${workspaceName}` : ''
  if (alert.kind === 'limited') {
    const at = chatTime(alert.agent.continueAt)
    return { title, body: `${t('Usage limit')}${where}${at ? `\n${tf('Continues by itself at {}', at)}` : ''}` }
  }
  if (alert.kind !== 'needs-you') {
    return { title, body: `${t(alert.kind === 'failed' ? 'Stopped with an error' : 'Finished')}${where}` }
  }
  const { permission } = alert
  if (permission.kind === 'question') return { title, body: `${t('Has a question for you')}${where}` }
  if (permission.kind === 'plan') return { title, body: `${t('Has a plan for you to review')}${where}` }
  const detail =
    permission.description.length > 120 ? `${permission.description.slice(0, 119)}…` : permission.description
  const what = detail ? `${permission.title}: ${detail}` : permission.title
  return { title, body: `${t('Needs your permission')}${where}\n${what}` }
}

/**
 * Where an agent works, as a notification says it: its project's name as
 * the sidebar shows it (the project's record, renamed or not: a workspace
 * keeps a copy of the names it was made with), and a worktree's branch.
 */
export function placeName(workspace: Workspace, projects: Record<string, Project>): string {
  const project = projects[workspace.projectId]?.name || workspace.projectName || folderName(workspace.projectRoot)
  return workspace.kind === 'worktree' && workspace.branch ? `${project} / ${workspace.branch}` : project
}

/** How many agents wait for an answer: the Dock's badge. */
export function waitingCount(agents: Record<string, Agent>): number {
  return Object.values(agents).filter((a) => !a.archived && a.pending.length > 0).length
}

export interface AttentionDecision {
  agent: Agent
  parent?: Agent
  permission: Permission
}

export interface GlobalAttentionSummary {
  decisions: AttentionDecision[]
  problems: Agent[]
  readyWorkers: Agent[]
  total: number
}

/** Consecutive failed delegated workers before the service trips the parent circuit breaker. */
export { MAX_CONSECUTIVE_WORKER_FAILURES }

/**
 * True when `a` has an active collaboration pause or tripped circuit breaker
 * that the user can resume. Legacy timed-out supervised workers and torn-down
 * scheduled runs that have no queued deliveries are excluded.
 */
export function isCollaborationPaused(a: Agent): boolean {
  const breakerTripped = (a.consecutiveWorkerFailures ?? 0) >= MAX_CONSECUTIVE_WORKER_FAILURES
  if (!a.collaborationStopped && !breakerTripped) return false
  if ((isSupervisedWorker(a) || a.scheduled) && (a.pendingInboxCount ?? 0) === 0) return false
  return true
}

/**
 * Aggregates everything needing the user across all non-archived conversations and
 * supervised workers (shared by Desktop's "Needs you" page and Mobile's Decisions screen):
 * - `decisions`: pending permissions / questions across both top-level threads and workers
 * - `problems`: errored turns, interrupted runs, stopped collaboration, or tripped circuit breakers
 *   (not a turn the usage limit stopped, which goes on by itself: `continueAt`)
 * - `readyWorkers`: idle supervised workers with unapplied git worktree diffs or unapplied
 *   `isolated-dir` artifacts (finishing alone never counts)
 */
const summaryCache = new WeakMap<Record<string, Agent>, GlobalAttentionSummary>()

export function globalAttentionSummary(agents: Record<string, Agent>): GlobalAttentionSummary {
  const cached = summaryCache.get(agents)
  if (cached) return cached
  const decisions: AttentionDecision[] = []
  const problems: Agent[] = []
  const readyWorkers: Agent[] = []

  for (const a of Object.values(agents)) {
    if (a.archived) continue
    const parent = a.parentId ? agents[a.parentId] : undefined
    for (const permission of a.pending) {
      decisions.push({ agent: a, parent, permission })
    }
    const paused = isCollaborationPaused(a)
    const interrupted = a.requiresAttention && a.attentionReason === 'interrupted'
    const failed = a.requiresAttention && a.status === 'error' && !a.continueAt
    if (failed || interrupted || paused) {
      problems.push(a)
    }
    // Only unapplied changes count; a worker merely finishing is not a decision.
    if (isSupervisedWorker(a) && a.status === 'idle' && isWorkerActionableForApply(a, parent)) {
      readyWorkers.push(a)
    }
  }

  problems.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  readyWorkers.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const total = decisions.length + problems.length + readyWorkers.length
  const result: GlobalAttentionSummary = { decisions, problems, readyWorkers, total }
  summaryCache.set(agents, result)
  return result
}

/** Total count of items currently needing user attention across all conversations & workers. */
export function globalAttentionCount(agents: Record<string, Agent>): number {
  return globalAttentionSummary(agents).total
}
