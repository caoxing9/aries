// Where a conversation's New conversation (the bar's menu, `/clear`) starts.
// In the conversation's own folder, unless that is a worktree: a worktree is
// one piece of work's (its branch, its uncommitted changes), so a new one goes
// back to its project's checkout, as a new piece of work would; picked again
// on the draft when meant otherwise. Fork into new agent keeps the worktree.

import type { Workspace } from '@aries/core/model'

export type NewPlace = { workspaceId: string } | { projectId: string }

const trim = (path: string) => path.replace(/\/+$/, '')

export function newConversationPlace(workspace: Workspace, workspaces: Record<string, Workspace>): NewPlace {
  if (workspace.kind !== 'worktree') return { workspaceId: workspace.id }
  const checkouts = Object.values(workspaces).filter(
    (w) => w.projectId === workspace.projectId && w.kind !== 'worktree' && !w.archiving,
  )
  // The project's own folder first; another checkout of it after.
  const home = checkouts.find((w) => trim(w.directory) === trim(w.projectRoot)) ?? checkouts[0]
  return home ? { workspaceId: home.id } : { projectId: workspace.projectId }
}
