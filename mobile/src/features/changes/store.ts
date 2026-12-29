import { useEffect } from 'react'
import { create } from 'zustand'
import {
  type Changes,
  type ChangesCoreState,
  type ChangesStoreAdapter,
  createChangesStore,
  EMPTY_CHANGES,
} from '@aries/core/changesStore'
import type { Session } from '@aries/core/session'
import { useActive } from '@/lib/app'

export type { Changes }

export const MAX_CHANGES_ENTRIES = 12

export const useChanges = create<Record<string, Changes>>(() => ({}))

let watching: string | null = null

const useChangesAdapter: ChangesStoreAdapter = {
  getState: () => ({ changes: useChanges.getState(), watching }),
  setState: (partial) => {
    const current: ChangesCoreState = { changes: useChanges.getState(), watching }
    const next = typeof partial === 'function' ? partial(current) : partial
    if (next.watching !== undefined) watching = next.watching
    if (next.changes !== undefined && next.changes !== current.changes) {
      useChanges.setState(next.changes, true)
    }
  },
  subscribe: (listener) =>
    useChanges.subscribe((changes, prev) => listener({ changes, watching }, { changes: prev, watching })),
}

const changes = createChangesStore({
  store: useChangesAdapter,
  maxEntries: MAX_CHANGES_ENTRIES,
})

export const bindChangesSession = (next: Session | null): void => changes.bindSession(next)
export const clearChangesCache = (): void => changes.clearCache()
export const reloadChanges = (cwd: string): void => changes.reloadChanges(cwd)

export function useWorkspaceChanges(cwd: string | undefined): Changes {
  const host = useActive((a) => a.session)
  useEffect(() => {
    if (!cwd || !host) return
    return changes.watchChanges(cwd)
  }, [cwd, host])
  return useChanges((s) => (cwd ? s[cwd] : undefined)) ?? EMPTY_CHANGES
}
