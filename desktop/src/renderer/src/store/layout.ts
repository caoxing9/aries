// Which workspace panels are open and how wide: kept across runs.

import { create } from 'zustand'

interface Layout {
  /** The open right panel's id, or none. */
  right: string | null
  rightWidth: number
  /** The open bottom panel's id, or none. */
  bottom: string | null
  bottomHeight: number
  sidebarWidth: number
  sidebarHidden: boolean
}

const KEY = 'sophon.layout'

const initial: Layout = {
  right: null,
  rightWidth: 440,
  bottom: null,
  bottomHeight: 280,
  sidebarWidth: 264,
  sidebarHidden: false,
}

function load(): Layout {
  try {
    return { ...initial, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Layout>) }
  } catch {
    return initial
  }
}

export const useLayout = create<Layout>(load)

useLayout.subscribe((layout) => localStorage.setItem(KEY, JSON.stringify(layout)))

export function togglePanel(id: string, placement: 'right' | 'bottom'): void {
  useLayout.setState((l) => (placement === 'right' ? { right: l.right === id ? null : id } : { bottom: l.bottom === id ? null : id }))
}

export function openPanel(id: string, placement: 'right' | 'bottom'): void {
  useLayout.setState(placement === 'right' ? { right: id } : { bottom: id })
}

export function toggleSidebar(): void {
  useLayout.setState((l) => ({ sidebarHidden: !l.sidebarHidden }))
}
