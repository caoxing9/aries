import { t, tf } from './i18n'
import {
  type Agent,
  folderName,
  isMuted,
  isSupervisedWorker,
  isWaitingOnWorkers,
  isWorkerActionableForApply,
  MAX_CONSECUTIVE_WORKER_FAILURES,
  type Permission,
  type Project,
  type Workspace,
} from './model'
import { chatTime } from './text'

export type Alert =
  | { kind: 'finished' | 'failed' | 'limited'; agent: Agent }
  | { kind: 'needs-you'; agent: Agent; permission: Permission }

const working = (status: string) => status === 'running' || status === 'initializing'
const active = (a: Agent) => working(a.status) || isWaitingOnWorkers(a)

export function alertsBetween(before: Record<string, Agent>, after: Record<string, Agent>): Alert[] {
  const alerts: Alert[] = []
  for (const agent of Object.values(after)) {
    const was = before[agent.id]
    if (!was || was === agent || agent.archived) continue
    const asked = new Set(was.pending.map((p) => p.id))
    const permission = agent.pending.find((p) => !asked.has(p.id))
    if (permission) {
      alerts.push({ kind: 'needs-you', agent, permission })
    } else if (!isSupervisedWorker(agent) && active(was) && !active(agent) && !agent.pending.length) {
      const failed = agent.status === 'error' && !agent.continueAt
      if (!failed && isMuted(agent, after)) continue
      if (agent.status === 'error') alerts.push({ kind: failed ? 'failed' : 'limited', agent })
      else if (agent.status === 'idle') alerts.push({ kind: 'finished', agent })
    }
  }
  return alerts
}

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

export function placeName(workspace: Workspace, projects: Record<string, Project>): string {
  const project = projects[workspace.projectId]?.name || workspace.projectName || folderName(workspace.projectRoot)
  return workspace.kind === 'worktree' && workspace.branch ? `${project} / ${workspace.branch}` : project
}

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

export { MAX_CONSECUTIVE_WORKER_FAILURES }

export function isCollaborationPaused(a: Agent): boolean {
  const breakerTripped = (a.consecutiveWorkerFailures ?? 0) >= MAX_CONSECUTIVE_WORKER_FAILURES
  if (!a.collaborationStopped && !breakerTripped) return false
  if ((isSupervisedWorker(a) || a.scheduled) && (a.pendingInboxCount ?? 0) === 0) return false
  return true
}

const summaryCache = new WeakMap<Record<string, Agent>, GlobalAttentionSummary>()

function isUserOwnedDeliverable(a: Agent, parent?: Agent): boolean {
  if (a.workerState?.deliverable) return a.workerState.deliverable.owner === 'user'
  if (a.lineage?.managedBy !== 'agent') return true
  const parentStranded = !!parent?.collaborationStopped || (parent?.status === 'error' && !parent.continueAt)
  return parentStranded || !!a.lineage.userMention
}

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
    if (
      isSupervisedWorker(a) &&
      a.status === 'idle' &&
      isWorkerActionableForApply(a, parent) &&
      isUserOwnedDeliverable(a, parent)
    ) {
      readyWorkers.push(a)
    }
  }

  const cmpIsoDesc = (a: string, b: string) => (b > a ? 1 : b < a ? -1 : 0)
  problems.sort((a, b) => cmpIsoDesc(a.updatedAt, b.updatedAt))
  readyWorkers.sort((a, b) => cmpIsoDesc(a.updatedAt, b.updatedAt))
  const total = decisions.length + problems.length + readyWorkers.length
  const result: GlobalAttentionSummary = { decisions, problems, readyWorkers, total }
  summaryCache.set(agents, result)
  return result
}

export function globalAttentionCount(agents: Record<string, Agent>): number {
  return globalAttentionSummary(agents).total
}
