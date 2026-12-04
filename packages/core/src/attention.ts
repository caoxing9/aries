// What is worth telling someone who is not looking: an agent that finished
// (or failed) its turn, or one that asks for something (a permission, a
// plan to approve, a question). Found by comparing the agents before and
// after a change, so it does not matter which event brought it.

import { type Agent, folderName, isSupervisedWorker, type Permission, type Project, type Workspace } from './model'

export type Alert =
  | { kind: 'finished' | 'failed'; agent: Agent }
  | { kind: 'needs-you'; agent: Agent; permission: Permission }

const working = (status: string) => status === 'running' || status === 'initializing'

/**
 * The alerts between two sets of agents. Agents seen for the first time
 * (the first load, one just made) say nothing; sub-agents and archived ones
 * neither: their parent speaks for them.
 */
export function alertsBetween(before: Record<string, Agent>, after: Record<string, Agent>): Alert[] {
  const alerts: Alert[] = []
  for (const agent of Object.values(after)) {
    const was = before[agent.id]
    if (!was || was === agent || agent.parentId || agent.archived) continue
    const asked = new Set(was.pending.map((p) => p.id))
    const permission = agent.pending.find((p) => !asked.has(p.id))
    if (permission) {
      alerts.push({ kind: 'needs-you', agent, permission })
    } else if (working(was.status) && !working(agent.status) && !agent.pending.length) {
      if (agent.status === 'error') alerts.push({ kind: 'failed', agent })
      else if (agent.status === 'idle') alerts.push({ kind: 'finished', agent })
    }
  }
  return alerts
}

/** The notification's words for an alert. */
export function notificationText(alert: Alert, workspaceName?: string): { title: string; body: string } {
  const title = alert.agent.title
  const where = workspaceName ? ` · ${workspaceName}` : ''
  if (alert.kind !== 'needs-you') {
    return { title, body: alert.kind === 'failed' ? `Stopped with an error${where}` : `Finished${where}` }
  }
  const { permission } = alert
  if (permission.kind === 'question') return { title, body: `Has a question for you${where}` }
  if (permission.kind === 'plan') return { title, body: `Has a plan for you to review${where}` }
  const detail =
    permission.description.length > 120 ? `${permission.description.slice(0, 119)}…` : permission.description
  const what = detail ? `${permission.title}: ${detail}` : permission.title
  return { title, body: `Needs your permission${where}\n${what}` }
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
  doneConversations: Agent[]
  total: number
}

/** Consecutive failed delegated workers before the service trips the parent circuit breaker. */
export const MAX_CONSECUTIVE_WORKER_FAILURES = 3

/**
 * Aggregates everything needing the user across all non-archived conversations and
 * supervised workers (shared by Desktop's "Needs you" page and Mobile's Decisions screen):
 * - `decisions`: pending permissions / questions across both top-level threads and workers
 * - `problems`: errored turns, stopped collaboration, or tripped circuit breakers
 * - `readyWorkers`: idle supervised workers with unapplied git worktree diffs, unapplied
 *   `isolated-dir` artifacts, or unread completed non-notifying / reviewer outputs
 * - `doneConversations`: unread finished top-level conversations
 */
export function globalAttentionSummary(agents: Record<string, Agent>): GlobalAttentionSummary {
  const decisions: AttentionDecision[] = []
  const problems: Agent[] = []
  const readyWorkers: Agent[] = []
  const doneConversations: Agent[] = []

  for (const a of Object.values(agents)) {
    if (a.archived) continue
    const parent = a.parentId ? agents[a.parentId] : undefined
    for (const permission of a.pending) {
      decisions.push({ agent: a, parent, permission })
    }
    const breakerTripped = (a.consecutiveWorkerFailures ?? 0) >= MAX_CONSECUTIVE_WORKER_FAILURES
    if ((a.requiresAttention && a.status === 'error') || a.collaborationStopped || breakerTripped) {
      problems.push(a)
    }
    const isSupervised = isSupervisedWorker(a)
    if (isSupervised && a.status === 'idle') {
      const hasUnappliedWorktree =
        a.lineage?.isolation === 'worktree' &&
        !a.lineage.appliedAt &&
        !a.lineage.worktreeRemoved &&
        ((a.lineage.diffStat?.files.length ?? 0) > 0 ||
          (a.lineage.diffStat?.additions ?? 0) > 0 ||
          (a.lineage.diffStat?.deletions ?? 0) > 0)
      const hasUnappliedArtifacts =
        a.lineage?.isolation === 'isolated-dir' &&
        !a.lineage.appliedAt &&
        !a.lineage.worktreeRemoved &&
        (a.lineage.artifacts?.length ?? 0) > 0
      const hasUnreadCompletedOutput =
        a.requiresAttention &&
        a.attentionReason !== 'error' &&
        (a.lineage?.role === 'reviewer' || a.lineage?.notifyParent === false)
      if (hasUnappliedWorktree || hasUnappliedArtifacts || hasUnreadCompletedOutput) {
        readyWorkers.push(a)
      }
    } else if (!isSupervised && a.requiresAttention && a.status === 'idle' && a.pending.length === 0) {
      doneConversations.push(a)
    }
  }

  problems.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  readyWorkers.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  doneConversations.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const total = decisions.length + problems.length + readyWorkers.length + doneConversations.length
  return { decisions, problems, readyWorkers, doneConversations, total }
}

/** Total count of items currently needing user attention across all conversations & workers. */
export function globalAttentionCount(agents: Record<string, Agent>): number {
  return globalAttentionSummary(agents).total
}
