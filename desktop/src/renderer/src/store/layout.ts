// How the window is laid out, kept across runs: the sidebar (its width,
// hidden or not, the projects folded and their order) and the explorer at
// the right (open or put away, the panels
// opened in it as tabs and the one shown; none opened, its launcher), and
// the bottom panel.

import { create } from 'zustand'
import { DEFAULT_ORGANIZE, type Organize } from '@aries/core/sidebar'

interface Layout {
  /** The right panel shown now: the explorer's tab while it is open, else none. Derived; set the explorer instead. */
  right: string | null
  /** The explorer's width. */
  rightWidth: number
  /** The explorer is open (it is unless put away). */
  explorerOpen: boolean
  /** The panels opened in the explorer, in their tabs' order. */
  explorerTabs: string[]
  /** The one shown; none, the launcher. */
  explorerTab: string | null
  /** The open bottom panel's id, or none. */
  bottom: string | null
  bottomHeight: number
  sidebarWidth: number
  sidebarHidden: boolean
  /** Projects (and `pinned`) folded in the sidebar. */
  collapsed: string[]
  /** The projects' order, as dragged (ids). */
  projectOrder: string[]
  /** How the sidebar lists conversations: grouping, order, agent. */
  organize: Organize
}

const KEY = 'aries.layout'

/** The sidebar's and the explorer's widths: the default, the least and the most (the explorer's most is what the conversation's least leaves). */
export const SIDEBAR_WIDTH = 272
export const SIDEBAR_MIN = 220
export const SIDEBAR_MAX = 480
export const EXPLORER_WIDTH = 300
export const EXPLORER_MIN = 240
/** Below this window width there is no room for the explorer. */
export const EXPLORER_FITS = 900

const initial: Layout = {
  right: null,
  rightWidth: EXPLORER_WIDTH,
  explorerOpen: true,
  explorerTabs: [],
  explorerTab: null,
  bottom: null,
  bottomHeight: 280,
  sidebarWidth: SIDEBAR_WIDTH,
  sidebarHidden: false,
  collapsed: [],
  projectOrder: [],
  organize: DEFAULT_ORGANIZE,
}

const derive = (l: Layout): string | null => (l.explorerOpen ? l.explorerTab : null)

/** Ephemeral right-panel ids that should never persist across app restarts. */
const EPHEMERAL_TABS = new Set(['workers'])

function stripEphemeral(layout: Layout): Layout {
  const explorerTabs = layout.explorerTabs.filter((id) => !EPHEMERAL_TABS.has(id))
  const explorerTab =
    layout.explorerTab && !EPHEMERAL_TABS.has(layout.explorerTab)
      ? layout.explorerTab
      : (explorerTabs[explorerTabs.length - 1] ?? null)
  return { ...layout, explorerTabs, explorerTab }
}

function load(): Layout {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Layout>
    // Sections, which there were once, are not carried over.
    const { sections: _gone, ...organize } = (saved.organize ?? {}) as Partial<Organize> & { sections?: unknown }
    const layout = stripEphemeral({ ...initial, ...saved, organize: { ...DEFAULT_ORGANIZE, ...organize } })
    // A layout from before the explorer: its right panel becomes the explorer's tab.
    if (saved.explorerTabs === undefined && saved.right && !EPHEMERAL_TABS.has(saved.right)) {
      layout.explorerTabs = [saved.right]
      layout.explorerTab = saved.right
    }
    return { ...layout, right: derive(layout) }
  } catch {
    return initial
  }
}

export const useLayout = create<Layout>(load)

useLayout.subscribe((layout) => {
  const right = derive(layout)
  if (right !== layout.right) {
    useLayout.setState({ right })
    return
  }
  if (typeof localStorage !== 'undefined') localStorage.setItem(KEY, JSON.stringify(stripEphemeral(layout)))
})

/** Shows `id` in the explorer: opened as a tab if it was not, and the explorer opened if put away. */
export function showExplorerTab(id: string, options?: { prepend?: boolean }): void {
  useLayout.setState((l) => ({
    explorerOpen: true,
    explorerTabs: l.explorerTabs.includes(id)
      ? l.explorerTabs
      : options?.prepend
        ? [id, ...l.explorerTabs]
        : [...l.explorerTabs, id],
    explorerTab: id,
  }))
}

/**
 * Shows `id` in the explorer, or closes it when it is currently shown.
 * With `collapseWhenEmpty`, closing the only open tab also collapses the explorer
 * instead of leaving the empty launcher behind.
 */
export function toggleExplorerTab(id: string, options?: { prepend?: boolean; collapseWhenEmpty?: boolean }): void {
  const l = useLayout.getState()
  if (l.explorerOpen && l.explorerTab === id) {
    const remaining = l.explorerTabs.filter((t) => t !== id)
    if (options?.collapseWhenEmpty && remaining.length === 0) {
      useLayout.setState({ explorerOpen: false, explorerTabs: [], explorerTab: null })
    } else {
      closeExplorerTab(id)
    }
  } else {
    showExplorerTab(id, options)
  }
}

/** Closes a panel's tab; the one shown, its neighbour shows (none left, the launcher). */
export function closeExplorerTab(id: string): void {
  useLayout.setState((l) => {
    const at = l.explorerTabs.indexOf(id)
    if (at < 0) return {}
    const tabs = l.explorerTabs.filter((t) => t !== id)
    const tab = l.explorerTab === id ? (tabs[at] ?? tabs[tabs.length - 1] ?? null) : l.explorerTab
    return { explorerTabs: tabs, explorerTab: tab }
  })
}

export function toggleExplorer(): void {
  useLayout.setState((l) => ({ explorerOpen: !l.explorerOpen }))
}

/** A right panel: shown, or closed when it is the one shown (⇧⌘D, ⇧⌘F); a bottom one toggles. */
export function togglePanel(id: string, placement: 'right' | 'bottom'): void {
  if (placement === 'bottom') {
    useLayout.setState((l) => ({ bottom: l.bottom === id ? null : id }))
    return
  }
  const l = useLayout.getState()
  if (l.explorerOpen && l.explorerTab === id) closeExplorerTab(id)
  else showExplorerTab(id)
}

export function openPanel(id: string, placement: 'right' | 'bottom'): void {
  if (placement === 'right') showExplorerTab(id)
  else useLayout.setState({ bottom: id })
}

export function toggleSidebar(): void {
  useLayout.setState((l) => ({ sidebarHidden: !l.sidebarHidden }))
}

export function setSidebarWidth(width: number): void {
  useLayout.setState({ sidebarWidth: Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, width)) })
}

export function toggleCollapsed(key: string): void {
  useLayout.setState((l) => ({
    collapsed: l.collapsed.includes(key) ? l.collapsed.filter((k) => k !== key) : [...l.collapsed, key],
  }))
}

export function expand(key: string): void {
  useLayout.setState((l) => (l.collapsed.includes(key) ? { collapsed: l.collapsed.filter((k) => k !== key) } : {}))
}

/** Moves project `id` to `index` among `ids` (the projects as listed now, `id` among them). */
export function moveProject(ids: string[], id: string, index: number): void {
  const rest = ids.filter((x) => x !== id)
  rest.splice(Math.max(0, Math.min(index, rest.length)), 0, id)
  useLayout.setState({ projectOrder: rest })
}

export function setOrganize(patch: Partial<Organize>): void {
  useLayout.setState((l) => ({ organize: { ...l.organize, ...patch } }))
}
