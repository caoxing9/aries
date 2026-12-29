import { createStore, type StoreApi } from 'zustand/vanilla'
import { type DiffFile, diffSetOf } from './diffView'
import type { Session } from './session'

type Json = Record<string, unknown>

export const DEFAULT_MAX_CHANGES_ENTRIES = 6
export const SUBSCRIBE_DIFF_TIMEOUT_MS = 120_000

export interface Changes {
  loaded: boolean
  files: DiffFile[]
  tooLarge: boolean
  error?: string
}

export const EMPTY_CHANGES: Changes = {
  loaded: false,
  files: [],
  tooLarge: false,
}

export interface ChangesCoreState {
  changes: Record<string, Changes>
  watching: string | null
}

export const emptyChangesCore = (): ChangesCoreState => ({
  changes: {},
  watching: null,
})

export interface ChangesStoreAdapter {
  getState: () => ChangesCoreState
  getInitialState?: () => ChangesCoreState
  setState: (partial: Partial<ChangesCoreState> | ((state: ChangesCoreState) => Partial<ChangesCoreState>)) => void
  subscribe: (listener: (state: ChangesCoreState, prevState: ChangesCoreState) => void) => () => void
}

export interface ChangesStoreOptions {
  store?: ChangesStoreAdapter
  maxEntries?: number
  unwatchedEvictMs?: number
  onDiffUpdate?: (cwd: string) => void
  onWorkspacesRemoved?: (removedDirs: ReadonlySet<string>) => void
}

export function pruneChangesMap(
  changes: Record<string, Changes>,
  activeCwd: string | null,
  max = DEFAULT_MAX_CHANGES_ENTRIES,
): Record<string, Changes> {
  const keys = Object.keys(changes)
  if (keys.length <= max) return changes
  let excess = keys.length - max
  const next = { ...changes }
  for (const k of keys) {
    if (excess <= 0) break
    if (activeCwd && k === activeCwd) continue
    delete next[k]
    excess -= 1
  }
  return next
}

export type ChangesStore = ReturnType<typeof createChangesStore>

export function createChangesStore(options: ChangesStoreOptions = {}) {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_CHANGES_ENTRIES
  const unwatchedEvictMs = options.unwatchedEvictMs

  const store: StoreApi<ChangesCoreState> = options.store
    ? (() => {
        const initialSnapshot = options.store.getState()
        return {
          getState: options.store.getState,
          getInitialState: options.store.getInitialState ?? (() => initialSnapshot),
          setState: options.store.setState as StoreApi<ChangesCoreState>['setState'],
          subscribe: options.store.subscribe,
        }
      })()
    : createStore<ChangesCoreState>(() => emptyChangesCore())

  const set = store.setState
  const get = store.getState

  let session: Session | null = null
  let unbindSession: (() => void) | null = null
  let watched: string | null = null
  let watchers = 0
  let generation = 0
  let watchEpoch = 0
  const evictTimers = new Map<string, ReturnType<typeof setTimeout>>()

  function cancelEvict(cwd: string): void {
    const timer = evictTimers.get(cwd)
    if (timer === undefined) return
    clearTimeout(timer)
    evictTimers.delete(cwd)
  }

  function clearEvictTimers(): void {
    for (const timer of evictTimers.values()) clearTimeout(timer)
    evictTimers.clear()
  }

  function evictChanges(cwd: string): void {
    cancelEvict(cwd)
    set((s) => {
      if (!(cwd in s.changes)) return s
      const { [cwd]: _gone, ...changes } = s.changes
      return { changes }
    })
  }

  function scheduleEvict(cwd: string): void {
    if (unwatchedEvictMs === undefined || unwatchedEvictMs < 0) return
    cancelEvict(cwd)
    evictTimers.set(
      cwd,
      setTimeout(() => {
        evictTimers.delete(cwd)
        if (watched !== cwd) evictChanges(cwd)
      }, unwatchedEvictMs),
    )
  }

  function storeChanges(cwd: string, value: Changes): void {
    set((s) => {
      const { [cwd]: _old, ...rest } = s.changes
      return { changes: pruneChangesMap({ ...rest, [cwd]: value }, watched, maxEntries) }
    })
  }

  function setChanges(cwd: string, payload: Json): void {
    const d = diffSetOf(payload)
    storeChanges(cwd, { loaded: true, files: d.files, tooLarge: d.tooLarge, error: d.error })
  }

  function subscribe(cwd: string): void {
    const client = session?.client
    if (!client) return
    const gen = generation
    client
      .request('subscribe_checkout_diff_request', { cwd, compare: { mode: 'uncommitted' } }, SUBSCRIBE_DIFF_TIMEOUT_MS)
      .then((p) => {
        if (gen === generation && watched === cwd) setChanges(cwd, p)
      })
      .catch((error: unknown) => {
        if (gen !== generation || watched !== cwd) return
        const message = error instanceof Error ? error.message : String(error)
        storeChanges(cwd, {
          ...(get().changes[cwd] ?? EMPTY_CHANGES),
          loaded: true,
          error: message,
        })
      })
  }

  function unsubscribe(cwd: string): void {
    const client = session?.client
    if (!client || client.state.status !== 'open') return
    void client.request('unsubscribe_checkout_diff_request', { subscriptionId: cwd }).catch(() => {})
  }

  function watchChanges(cwd: string): () => void {
    cancelEvict(cwd)
    if (watched === cwd) {
      watchers += 1
    } else {
      const previous = watched
      if (previous) {
        unsubscribe(previous)
        scheduleEvict(previous)
      }
      watchEpoch += 1
      watched = cwd
      watchers = 1
      set({ watching: cwd })
      if (session?.client.state.status === 'open') subscribe(cwd)
    }
    const epoch = watchEpoch
    let active = true
    return () => {
      if (!active) return
      active = false
      if (epoch !== watchEpoch || watched !== cwd || --watchers > 0) return
      watched = null
      set({ watching: null })
      unsubscribe(cwd)
      scheduleEvict(cwd)
    }
  }

  function reloadChanges(cwd: string): void {
    storeChanges(cwd, { ...(get().changes[cwd] ?? EMPTY_CHANGES), loaded: false, error: undefined })
    subscribe(cwd)
  }

  function refreshChanges(cwd: string): void {
    if (watched === cwd) subscribe(cwd)
  }

  function clearCache(): void {
    generation += 1
    watchEpoch += 1
    clearEvictTimers()
    watched = null
    watchers = 0
    set({ changes: {}, watching: null })
  }

  function bindSession(next: Session | null): void {
    if (watched) unsubscribe(watched)
    unbindSession?.()
    unbindSession = null
    session = next
    clearCache()
    if (!next) return
    const offEvent = next.client.onEvent((type, payload) => {
      if (type !== 'checkout_diff_update') return
      const cwd = typeof payload.cwd === 'string' ? payload.cwd : ''
      if (!cwd) return
      setChanges(cwd, payload)
      options.onDiffUpdate?.(cwd)
    })
    let wasOpen = next.client.state.status === 'open'
    const offState = next.client.onState((state) => {
      const open = state.status === 'open'
      if (open && !wasOpen && watched) subscribe(watched)
      wasOpen = open
    })
    const offWorkspaces = next.store.subscribe((s, prev) => {
      if (s.workspaces === prev.workspaces) return
      const liveDirs = new Set(Object.values(s.workspaces).map((w) => w.directory))
      const removedDirs = new Set<string>()
      for (const w of Object.values(prev.workspaces)) {
        if (!liveDirs.has(w.directory) && w.directory !== watched) removedDirs.add(w.directory)
      }
      if (removedDirs.size === 0) return
      for (const dir of removedDirs) cancelEvict(dir)
      set((st) => {
        let nextChanges: Record<string, Changes> | null = null
        for (const dir of removedDirs) {
          if (dir in st.changes) {
            nextChanges ??= { ...st.changes }
            delete nextChanges[dir]
          }
        }
        return nextChanges ? { changes: nextChanges } : st
      })
      options.onWorkspacesRemoved?.(removedDirs)
    })
    unbindSession = () => {
      offEvent()
      offState()
      offWorkspaces()
    }
  }

  return {
    store,
    getSession: () => session,
    bindSession,
    watchChanges,
    reloadChanges,
    refreshChanges,
    evictChanges,
    clearCache,
  }
}
