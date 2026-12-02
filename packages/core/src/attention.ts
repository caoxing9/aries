// What is worth telling someone who is not looking: an agent that finished
// (or failed) its turn, or one that asks for something (a permission, a
// plan to approve, a question). Found by comparing the agents before and
// after a change, so it does not matter which event brought it.

import { type Agent, folderName, type Permission, type Project, type Workspace } from './model'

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
