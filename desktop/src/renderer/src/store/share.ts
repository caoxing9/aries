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

export type Message =
  | {
      type: 'change'
      store: string
      key: string
      change: Change
      to?: string
    }
  | { type: 'hello'; from: string }

interface PostTarget {
  postMessage(message: Message): void
}

const channel = typeof window === 'undefined' || !window.aries ? null : new BroadcastChannel('aries.windows')

interface Shared {
  apply(key: string, change: Change): void
  all(): [string, Change][]
}

const shared = new Map<string, Shared & { flush(): void }>()

export interface ShareOptions<S extends object> {
  keys?: (keyof S & string)[]
  own?: (id: string) => boolean
  late?: boolean
  debounceMs?: number
}

export function bindSharedStore<S extends object>(
  name: string,
  store: StoreApi<S>,
  target: PostTarget,
  { keys, own, late, debounceMs = 0 }: ShareOptions<S> = {},
): Shared & { flush(): void; dispose(): void } {
  const read = (key: string): unknown => (store.getState() as Record<string, unknown>)[key]
  const watched = (): string[] => keys ?? Object.keys(store.getState())
  const known: Record<string, unknown> = Object.fromEntries(watched().map((key) => [key, read(key)]))
  let timer: ReturnType<typeof setTimeout> | null = null

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    for (const key of watched()) {
      const now = read(key)
      if (now === known[key]) continue
      const change = changeOf(known[key], now, own)
      known[key] = now
      if (change) target.postMessage({ type: 'change', store: name, key, change } satisfies Message)
    }
  }

  const unsubscribe = store.subscribe(() => {
    let dirty = false
    for (const key of watched()) {
      if (read(key) !== known[key]) {
        dirty = true
        break
      }
    }
    if (!dirty) return
    if (debounceMs > 0) {
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(flush, debounceMs)
    } else {
      flush()
    }
  })

  if (debounceMs > 0 && typeof window !== 'undefined') {
    window.addEventListener('pagehide', flush)
  }

  return {
    apply(key, change) {
      if (timer !== null) flush()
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
    flush,
    dispose() {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      unsubscribe()
      if (debounceMs > 0 && typeof window !== 'undefined') {
        window.removeEventListener('pagehide', flush)
      }
    },
  }
}

export function share<S extends object>(name: string, store: StoreApi<S>, options: ShareOptions<S> = {}): void {
  if (!channel) return
  shared.set(name, bindSharedStore(name, store, channel, options))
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

export function shareNow(name: string): void {
  shared.get(name)?.flush()
}

export function catchUp(): void {
  if (!isMainWindow) channel?.postMessage({ type: 'hello', from: windowId } satisfies Message)
}
