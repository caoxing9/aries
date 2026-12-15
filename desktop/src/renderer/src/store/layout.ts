// How the window is laid out, kept across runs: the sidebar (its width,
// hidden or not, the projects folded and their order) and the explorer at
// the right (open or put away, the panels
// opened in it as tabs and the one shown; none opened, its launcher), and
// the bottom panel. A conversation's own window starts with all of them put
// away, and what it opens is not kept; how the sidebar is arranged is every
// window's.

import { create } from 'zustand'
import { DEFAULT_ORGANIZE, type Organize, type UserGroup } from '@aries/core/sidebar'
import { saveSidebarGroups, setAgentGroup, useApp } from './app'
import { isMainWindow } from '@/lib/window'
import { share } from './share'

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

/** Right-panel ids that should never persist across app restarts (including retired tabs). */
const EPHEMERAL_TABS = new Set(['workers', 'summary'])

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
    // The groups were once kept here; the service keeps them now.
    const { grouping: _local, ...rest } = saved as Partial<Layout> & { grouping?: unknown }
    const layout = stripEphemeral({ ...initial, ...rest, organize: { ...DEFAULT_ORGANIZE, ...organize } })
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

/** `layout` with the conversation alone: how a conversation's own window opens. */
export const conversationAlone = (layout: Layout): Layout => ({
  ...layout,
  sidebarHidden: true,
  explorerOpen: false,
  right: null,
  bottom: null,
})

export const useLayout = create<Layout>(() => (isMainWindow ? load() : conversationAlone(load())))

share('layout', useLayout, { keys: ['collapsed', 'projectOrder', 'organize'] })

useLayout.subscribe((layout) => {
  const right = derive(layout)
  if (right !== layout.right) {
    useLayout.setState({ right })
    return
  }
  if (isMainWindow && typeof localStorage !== 'undefined')
    localStorage.setItem(KEY, JSON.stringify(stripEphemeral(layout)))
})

/** The panel an explorer tab shows: a panel opened several times has tabs `id:…`, each `id`'s. */
export const panelOfTab = (tab: string): string => tab.split(':')[0] ?? tab

/** A new tab's id for panel `id`, one more of a panel opened several times. */
export const newPanelTab = (id: string): string =>
  `${id}:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

/** Shows `id` in the explorer: opened as a tab if it was not, and the explorer opened if put away. */
export function showExplorerTab(id: string): void {
  useLayout.setState((l) => ({
    explorerOpen: true,
    explorerTabs: l.explorerTabs.includes(id) ? l.explorerTabs : [...l.explorerTabs, id],
    explorerTab: id,
  }))
}

/** Closes a panel's tab; reveals its neighbour, or automatically folds the explorer away when the last tab closes. */
export function closeExplorerTab(id: string): void {
  useLayout.setState((l) => {
    const at = l.explorerTabs.indexOf(id)
    if (at < 0) return {}
    const tabs = l.explorerTabs.filter((t) => t !== id)
    const tab = l.explorerTab === id ? (tabs[at] ?? tabs[tabs.length - 1] ?? null) : l.explorerTab
    return {
      explorerTabs: tabs,
      explorerTab: tab,
      ...(tabs.length === 0 ? { explorerOpen: false } : {}),
    }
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

// The user's own groups: the service keeps them (every client has them); what is folded is this Mac's.

const newGroupId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const groups = (): UserGroup[] => useApp.getState().sidebarGroups

/** A new group, last of them; its id. With `agentId`, that conversation is put in it. */
export function addGroup(name: string, agentId?: string): string {
  const id = newGroupId()
  saveSidebarGroups([...groups(), { id, name }])
  if (agentId) setAgentGroup(agentId, id)
  return id
}

export function renameGroup(id: string, name: string): void {
  saveSidebarGroups(groups().map((g) => (g.id === id ? { ...g, name } : g)))
}

/** A group taken away; its conversations are in none again (the service sees to it; nothing of theirs goes). */
export function removeGroup(id: string): void {
  saveSidebarGroups(groups().filter((g) => g.id !== id))
  useLayout.setState((l) => ({ collapsed: l.collapsed.filter((k) => k !== `group:${id}`) }))
}

/** A group moved to `to` among them (up from its menu, or dragged). */
export function moveGroup(id: string, to: number): void {
  const list = [...groups()]
  const at = list.findIndex((g) => g.id === id)
  if (at < 0 || to < 0 || to >= list.length || to === at) return
  list.splice(to, 0, ...list.splice(at, 1))
  saveSidebarGroups(list)
}

export { setAgentGroup as setGroup }
