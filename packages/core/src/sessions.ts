// Several computers' sessions read as one: their lists by computer, for a
// screen that shows every computer's conversations at once.

import type { Session, SessionState } from './session'

/** What a list of conversations is made from, of one computer. */
export type SessionLists = Pick<SessionState, 'projects' | 'workspaces' | 'agents' | 'sidebarGroups'>

export interface Listed {
  session: Session
  lists: SessionLists
}

const FIELDS = ['projects', 'workspaces', 'agents', 'sidebarGroups'] as const

/**
 * The lists of `sessions` (by computer) as a store React reads
 * (`useSyncExternalStore`): the same object until one of the lists changes,
 * a computer's entry the same until one of its own does.
 */
export function listsOf(sessions: Record<string, Session>): {
  get: () => Record<string, Listed>
  subscribe: (changed: () => void) => () => void
} {
  let kept: Record<string, Listed> | null = null
  const get = () => {
    const now: Record<string, Listed> = {}
    let changed = !kept
    for (const [key, session] of Object.entries(sessions)) {
      const state = session.store.getState()
      const was = kept?.[key]
      if (was && FIELDS.every((f) => was.lists[f] === state[f])) {
        now[key] = was
        continue
      }
      changed = true
      const { projects, workspaces, agents, sidebarGroups } = state
      now[key] = { session, lists: { projects, workspaces, agents, sidebarGroups } }
    }
    if (changed) kept = now
    return kept!
  }
  const subscribe = (changed: () => void) => {
    const offs = Object.values(sessions).map((s) => s.store.subscribe(changed))
    return () => {
      for (const off of offs) off()
    }
  }
  return { get, subscribe }
}
