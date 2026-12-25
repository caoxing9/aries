import { type ReactNode, useEffect, useState } from 'react'
import { MarkVisibility } from '@/components/WorkingMark'

export interface ViewabilityTracker {
  isVisible(key: string): boolean
  subscribe(key: string, cb: () => void): () => void
  update(keys: Iterable<string>): void
  reset(): void
}

export function createViewabilityTracker(): ViewabilityTracker {
  let visible: Set<string> | null = null
  const listeners = new Map<string, Set<() => void>>()

  const isVisible = (key: string): boolean => (visible === null ? true : visible.has(key))

  const subscribe = (key: string, cb: () => void): (() => void) => {
    let set = listeners.get(key)
    if (!set) {
      set = new Set()
      listeners.set(key, set)
    }
    set.add(cb)
    return () => {
      const cur = listeners.get(key)
      if (!cur) return
      cur.delete(cb)
      if (cur.size === 0) listeners.delete(key)
    }
  }

  const update = (keys: Iterable<string>): void => {
    const next = new Set(keys)
    const prev = visible
    visible = next
    for (const [key, set] of listeners) {
      const wasVisible = prev === null ? true : prev.has(key)
      const nowVisible = next.has(key)
      if (wasVisible !== nowVisible) {
        for (const cb of set) cb()
      }
    }
  }

  const reset = (): void => {
    const prev = visible
    if (prev === null) return
    visible = null
    for (const [key, set] of listeners) {
      if (!prev.has(key)) {
        for (const cb of set) cb()
      }
    }
  }

  return { isVisible, subscribe, update, reset }
}

export function RowMarkVisibility({
  tracker,
  rowKey,
  active,
  children,
}: {
  tracker: ViewabilityTracker
  rowKey: string
  active: boolean
  children: ReactNode
}) {
  const [visible, setVisible] = useState(() => (active ? tracker.isVisible(rowKey) : true))
  useEffect(() => {
    if (!active) return
    setVisible(tracker.isVisible(rowKey))
    return tracker.subscribe(rowKey, () => setVisible(tracker.isVisible(rowKey)))
  }, [tracker, rowKey, active])
  if (!active) return <>{children}</>
  return <MarkVisibility visible={visible}>{children}</MarkVisibility>
}
