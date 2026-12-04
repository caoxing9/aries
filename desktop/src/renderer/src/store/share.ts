// What the app's windows have in common and the service does not keep: the
// settings, what is typed and waits in a conversation's composer, the
// messages queued for its turn's end, how the sidebar is arranged. Each
// window has its own stores; a change to a shared part of one is told to the
// others, and a window that opens asks the main one for what there is. So a
// conversation opened in a second window has its draft there, and closing
// that window loses nothing. Where each window is (its view, its panels) is
// its own.

import type { StoreApi } from 'zustand'
import { isMainWindow, windowId } from '@/lib/window'

/** A part of a store as it changed: a record's entries that did, or the whole value. */
export type Change = { value: unknown } | { set: Record<string, unknown>; gone: string[] }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** What changed from `before` to `now`; `null`, nothing the others are told (`own`: a record's entries that are this window's alone). */
export function changeOf(before: unknown, now: unknown, own: (id: string) => boolean = () => false): Change | null {
  if (before === now) return null
  if (!isRecord(before) || !isRecord(now)) return { value: now }
  const set = Object.fromEntries(Object.entries(now).filter(([id, v]) => v !== before[id] && !own(id)))
  const gone = Object.keys(before).filter((id) => !(id in now) && !own(id))
  return gone.length || Object.keys(set).length ? { set, gone } : null
}

export function withChange(now: unknown, change: Change): unknown {
  if ('value' in change) return change.value
  const next = { ...(isRecord(now) ? now : {}), ...change.set }
  for (const id of change.gone) delete next[id]
  return next
}

type Message =
  | {
      type: 'change'
      store: string
      key: string
      change: Change
      /** The window that asked; else every one. */ to?: string
    }
  | { type: 'hello'; from: string }

// Only between the app's pages (not in the unit tests).
const channel = typeof window === 'undefined' || !window.aries ? null : new BroadcastChannel('aries.windows')

interface Shared {
  apply(key: string, change: Change): void
  /** All it shares, for a window that opens. */
  all(): [string, Change][]
}

const shared = new Map<string, Shared>()

/**
 * Keeps `keys` of `store` (all of it, when not said) the same in every
 * window. `own` names the entries of its records that stay this window's;
 * with `late`, a window that opens is not told what there was before it.
 */
export function share<S extends object>(
  name: string,
  store: StoreApi<S>,
  { keys, own, late }: { keys?: (keyof S & string)[]; own?: (id: string) => boolean; late?: boolean } = {},
): void {
  if (!channel) return
  const read = (key: string): unknown => (store.getState() as Record<string, unknown>)[key]
  const watched = (): string[] => keys ?? Object.keys(store.getState())
  // As the other windows have it.
  const known: Record<string, unknown> = Object.fromEntries(watched().map((key) => [key, read(key)]))
  store.subscribe(() => {
    for (const key of watched()) {
      const now = read(key)
      const change = changeOf(known[key], now, own)
      known[key] = now
      if (change) channel.postMessage({ type: 'change', store: name, key, change } satisfies Message)
    }
  })
  shared.set(name, {
    apply(key, change) {
      known[key] = withChange(read(key), change)
      store.setState({ [key]: known[key] } as Partial<S>)
    },
    all: () =>
      late
        ? []
        : watched().flatMap((key): [string, Change][] => {
            const change = changeOf({}, read(key), own)
            return change ? [[key, change]] : []
          }),
  })
}

channel?.addEventListener('message', ({ data }: MessageEvent<Message>) => {
  if (data.type === 'change') {
    if (!data.to || data.to === windowId) shared.get(data.store)?.apply(data.key, data.change)
  } else if (isMainWindow) {
    for (const [store, { all }] of shared)
      for (const [key, change] of all())
        channel.postMessage({ type: 'change', store, key, change, to: data.from } satisfies Message)
  }
})

/** Asks the main window for what there is: once every store is there. */
export function catchUp(): void {
  if (!isMainWindow) channel?.postMessage({ type: 'hello', from: windowId } satisfies Message)
}
