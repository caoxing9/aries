import { useMemo } from 'react'
import { type Agent, folderName, type Workspace } from '@aries/core/model'
import { workspaceNamedBy, workspaceTitle } from '@aries/core/sidebar'
import { openAgent, openWorkspace, useApp } from '@/store/app'
import { openFromHistory, useArchivedAgents } from './historyStore'
import { workspaceOwnName } from './records'

export interface Found {
  kind: 'workspace' | 'agent'
  id: string
  title: string
  where: string
  branch?: string
  at: string
  status: string
  worktree?: boolean
  archived?: Agent
}

function agentStatus(a: Agent): string {
  if (a.pending.length) return 'needs_input'
  if (a.status === 'running' || a.status === 'initializing') return 'running'
  if (a.continueAt) return 'waiting'
  if (a.status === 'error') return 'failed'
  return a.requiresAttention ? 'done' : ''
}

function whereIn(w: Workspace | undefined, cwd: string): string {
  const project = w ? w.projectName || folderName(w.projectRoot) : folderName(cwd)
  const own = w ? workspaceOwnName(w) : ''
  return own ? `${project} · ${own}` : project
}

export function useFindable(): Found[] {
  const workspaces = useApp((s) => s.workspaces)
  const agents = useApp((s) => s.agents)
  return useMemo(() => {
    const live = Object.values(workspaces).filter((w) => !w.archiving)
    const namedBy = new Set(live.map((w) => workspaceNamedBy(w, agents)?.id).filter(Boolean))
    const ws: Found[] = live.map((w: Workspace) => ({
      kind: 'workspace',
      id: w.id,
      title: workspaceTitle(w, agents),
      where: whereIn(w, w.projectRoot),
      branch: w.branch,
      at: w.activityAt,
      status: w.status,
      worktree: w.kind === 'worktree',
    }))
    const conversations: Found[] = Object.values(agents)
      .filter((a) => !a.archived && !a.parentId && a.workspaceId && workspaces[a.workspaceId] && !namedBy.has(a.id))
      .map((a) => {
        const w = workspaces[a.workspaceId!]
        return {
          kind: 'agent',
          id: a.id,
          title: a.title,
          where: whereIn(w, a.cwd),
          branch: w?.branch,
          at: a.lastUserMessageAt || a.updatedAt,
          status: agentStatus(a),
        }
      })
    return [...ws, ...conversations].sort((a, b) => b.at.localeCompare(a.at))
  }, [workspaces, agents])
}

export function useArchivedFindable(searching: boolean): Found[] {
  const archived = useArchivedAgents(searching)
  const workspaces = useApp((s) => s.workspaces)
  const agents = useApp((s) => s.agents)
  return useMemo(
    () =>
      archived
        .filter((a) => !agents[a.id])
        .map((a) => {
          const w = a.workspaceId ? workspaces[a.workspaceId] : undefined
          return {
            kind: 'agent' as const,
            id: a.id,
            title: a.title,
            where: whereIn(w, a.cwd),
            branch: w?.branch,
            at: a.lastUserMessageAt || a.updatedAt,
            status: '',
            archived: a,
          }
        })
        .sort((a, b) => b.at.localeCompare(a.at)),
    [archived, agents, workspaces],
  )
}

export const ARCHIVED_SHOWN = 20

export const foundFields = (f: Found) => [f.title, f.where, f.branch]

export function openFound(f: Found): void {
  if (f.archived) void openFromHistory(f.archived)
  else if (f.kind === 'workspace') openWorkspace(f.id)
  else openAgent(f.id)
}
