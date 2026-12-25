import type { StoreApi } from 'zustand'
import { isMainWindow, windowId } from '@/lib/window'

export type Change = { value: unknown } | { set: Record<string, unknown>; gone: string[] }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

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
      to?: string
    }
  | { type: 'hello'; from: string }

const channel = typeof window === 'undefined' || !window.aries ? null : new BroadcastChannel('aries.windows')

interface Shared {
  apply(key: string, change: Change): void
  all(): [string, Change][]
}

const shared = new Map<string, Shared>()

export function share<S extends object>(
  name: string,
  store: StoreApi<S>,
  { keys, own, late }: { keys?: (keyof S & string)[]; own?: (id: string) => boolean; late?: boolean } = {},
): void {
  if (!channel) return
  const read = (key: string): unknown => (store.getState() as Record<string, unknown>)[key]
  const watched = (): string[] => keys ?? Object.keys(store.getState())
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

export function catchUp(): void {
  if (!isMainWindow) channel?.postMessage({ type: 'hello', from: windowId } satisfies Message)
}
