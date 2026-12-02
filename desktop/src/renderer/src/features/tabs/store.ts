// What a workspace shows in place of its conversation, as tabs: a file opened from the tree or a
// reply, or the changes' diff (one file's, or all of them). The open files
// are the files store's (`useFiles().tabs`); this says which one, if any,
// is shown. Opening a conversation (or a new one) shows it again.

import { create } from 'zustand'
import type { PullRequestTab } from '@aries/core/github'
import { useApp } from '@/store/app'

export type Pane =
  | { kind: 'file'; path: string }
  | { kind: 'diff'; path: string | null }
  | { kind: 'pr'; repo: string; number: number; url?: string; tab?: PullRequestTab; openedAt?: number }

interface Panes {
  /** By workspace directory: the file, diff, or PR shown; absent, the conversation. */
  shown: Record<string, Pane | undefined>
}

export const usePanes = create<Panes>(() => ({ shown: {} }))

export function showPane(cwd: string, pane: Pane): void {
  usePanes.setState((s) => ({ shown: { ...s.shown, [cwd]: pane } }))
}

/** Back to the conversation. */
export function closePane(cwd: string): void {
  usePanes.setState((s) => (s.shown[cwd] ? { shown: { ...s.shown, [cwd]: undefined } } : s))
}

export function samePane(a: Pane | undefined, b: Pane | undefined): boolean {
  if (!a || !b || a.kind !== b.kind) return false
  if (a.kind === 'pr' && b.kind === 'pr') return a.repo === b.repo && a.number === b.number
  if (a.kind !== 'pr' && b.kind !== 'pr') return a.path === b.path
  return false
}

/** The directory of the workspace open now, if one is. */
export function openCwd(): string | undefined {
  const { view, workspaces } = useApp.getState()
  return view.kind === 'workspace' ? workspaces[view.workspaceId]?.directory : undefined
}

// A conversation opened (from the sidebar, a notification, the tab strip) or
// a new one started: it shows, not the file or diff.
let last = ''
useApp.subscribe((s) => {
  const v = s.view
  const key = v.kind === 'workspace' ? `${v.workspaceId}\0${v.agentId ?? ''}\0${s.drafting ?? ''}` : ''
  if (key === last) return
  const before = last
  last = key
  if (!before || v.kind !== 'workspace') return
  const cwd = s.workspaces[v.workspaceId]?.directory
  if (cwd) closePane(cwd)
})
