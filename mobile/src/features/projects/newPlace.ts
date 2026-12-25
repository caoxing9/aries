import type { Workspace } from '@aries/core/model'

export type NewPlace = { workspaceId: string } | { projectId: string }

const trim = (path: string) => path.replace(/\/+$/, '')

export function newConversationPlace(workspace: Workspace, workspaces: Record<string, Workspace>): NewPlace {
  if (workspace.kind !== 'worktree') return { workspaceId: workspace.id }
  const checkouts = Object.values(workspaces).filter(
    (w) => w.projectId === workspace.projectId && w.kind !== 'worktree' && !w.archiving,
  )
  const home = checkouts.find((w) => trim(w.directory) === trim(w.projectRoot)) ?? checkouts[0]
  return home ? { workspaceId: home.id } : { projectId: workspace.projectId }
}
