import type { Agent, Workspace } from '@aries/core/model'
import { openAgentId, useApp } from './app'

export function projectOfAgent(agent: Agent, workspaces: Record<string, Workspace>): string | undefined {
  return agent.workspaceId ? workspaces[agent.workspaceId]?.projectId : undefined
}

let newScreenProject: string | undefined
export function setNewScreenProject(id: string | undefined): void {
  newScreenProject = id
}

export function currentProject(): string | undefined {
  const { view, agents, workspaces, projects } = useApp.getState()
  const open = openAgentId()
  const fromOpen = open && agents[open] ? projectOfAgent(agents[open], workspaces) : undefined
  if (fromOpen) return fromOpen
  if (view.kind === 'workspace') return workspaces[view.workspaceId]?.projectId
  if (view.kind === 'new' && (newScreenProject || view.projectId)) return newScreenProject ?? view.projectId
  const latest = Object.values(agents)
    .filter((a) => !a.archived && projectOfAgent(a, workspaces))
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))[0]
  return (latest && projectOfAgent(latest, workspaces)) ?? Object.keys(projects)[0]
}
