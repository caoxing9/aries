// Focus mode: one project in front, everything else held back. The sidebar
// lists only that project's conversations, by what they ask of you; the
// other projects' notifications, sounds, Dock badge and island rows wait,
// and show again in the sidebar once it is left. Kept across runs, by this
// Mac.

import { create } from 'zustand'
import { type Agent, isSupervisedWorker, type Workspace } from '@aries/core/model'
import { rowStatus, type RowStatus } from '@aries/core/sidebar'
import { openAgentId, useApp } from './app'

interface Focus {
  /** The project in focus; none, focus mode is off. */
  projectId: string | null
}

const KEY = 'aries.focus'

function load(): Focus {
  try {
    const kept = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Focus> | null
    if (kept && typeof kept.projectId === 'string') {
      return { projectId: kept.projectId }
    }
  } catch {}
  return { projectId: null }
}

export const useFocus = create<Focus>(() => (typeof localStorage === 'undefined' ? { projectId: null } : load()))

if (typeof localStorage !== 'undefined') {
  useFocus.subscribe((s, prev) => {
    if (s.projectId !== prev.projectId) localStorage.setItem(KEY, JSON.stringify({ projectId: s.projectId }))
  })
}

/** The project a conversation is in, by its workspace. */
export function projectOfAgent(agent: Agent, workspaces: Record<string, Workspace>): string | undefined {
  return agent.workspaceId ? workspaces[agent.workspaceId]?.projectId : undefined
}

/** The project in focus, if it still exists. */
export function focusedProject(): string | null {
  const id = useFocus.getState().projectId
  return id && useApp.getState().projects[id] ? id : null
}

/** Whether a conversation is let through: always, out of focus mode; else when it is in the project in focus. */
export function inFocus(agent: Agent | undefined): boolean {
  const id = focusedProject()
  if (!id || !agent) return true
  return projectOfAgent(agent, useApp.getState().workspaces) === id
}

/** The agents let through: all of them, out of focus mode. */
export function agentsInFocus(agents: Record<string, Agent>): Record<string, Agent> {
  if (!focusedProject()) return agents
  return Object.fromEntries(Object.entries(agents).filter(([, a]) => inFocus(a)))
}

/** The project picked on the New screen while it shows (`../features/NewWorkspace`). */
let newScreenProject: string | undefined
export function setNewScreenProject(id: string | undefined): void {
  newScreenProject = id
}

/** The project focus starts on: the open conversation's, else the New screen's, else the latest worked in. */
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

export function enterFocus(projectId = currentProject()): void {
  if (projectId) useFocus.setState({ projectId })
}

export function exitFocus(): void {
  useFocus.setState({ projectId: null })
}

export function toggleFocus(): void {
  if (useFocus.getState().projectId) exitFocus()
  else enterFocus()
}

/** The sidebar's sections in focus, by what a conversation asks of you. */
export type FocusSection = 'needs' | 'running' | 'done' | 'rest'

export function focusSection(status: RowStatus): FocusSection {
  if (status === 'needs-you' || status === 'failed') return 'needs'
  if (status === 'running' || status === 'waiting') return 'running'
  if (status === 'done') return 'done'
  return 'rest'
}

export interface FocusLists {
  needs: Agent[]
  running: Agent[]
  done: Agent[]
  rest: Agent[]
}

/** The project's conversations by section, latest first. */
export function focusLists(
  projectId: string,
  agents: Record<string, Agent>,
  workspaces: Record<string, Workspace>,
): FocusLists {
  const out: FocusLists = { needs: [], running: [], done: [], rest: [] }
  const top = Object.values(agents)
    .filter((a) => !a.archived && !isSupervisedWorker(a))
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  for (const a of top) {
    if (projectOfAgent(a, workspaces) === projectId) out[focusSection(rowStatus(a, agents))].push(a)
  }
  return out
}
