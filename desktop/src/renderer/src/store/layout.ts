import { create } from 'zustand'
import { DEFAULT_ORGANIZE, type Organize, type UserGroup } from '@aries/core/sidebar'
import { saveSidebarGroups, setAgentGroup, useApp } from './app'
import { isMainWindow } from '@/lib/window'
import { share } from './share'

interface Layout {
  right: string | null
  rightWidth: number
  explorerOpen: boolean
  explorerTabs: string[]
  explorerTab: string | null
  bottom: string | null
  bottomHeight: number
  sidebarWidth: number
  sidebarHidden: boolean
  collapsed: string[]
  projectOrder: string[]
  organize: Organize
}

const KEY = 'aries.layout'

export const SIDEBAR_WIDTH = 272
export const SIDEBAR_MIN = 220
export const SIDEBAR_MAX = 480
export const EXPLORER_WIDTH = 300
export const EXPLORER_MIN = 240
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
    const { sections: _gone, ...organize } = (saved.organize ?? {}) as Partial<Organize> & { sections?: unknown }
    const { grouping: _local, ...rest } = saved as Partial<Layout> & { grouping?: unknown }
    const layout = stripEphemeral({ ...initial, ...rest, organize: { ...DEFAULT_ORGANIZE, ...organize } })
    if (saved.explorerTabs === undefined && saved.right && !EPHEMERAL_TABS.has(saved.right)) {
      layout.explorerTabs = [saved.right]
      layout.explorerTab = saved.right
    }
    return { ...layout, right: derive(layout) }
  } catch {
    return initial
  }
}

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

export const panelOfTab = (tab: string): string => tab.split(':')[0] ?? tab

export const newPanelTab = (id: string): string =>
  `${id}:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

export function showExplorerTab(id: string): void {
  useLayout.setState((l) => ({
    explorerOpen: true,
    explorerTabs: l.explorerTabs.includes(id) ? l.explorerTabs : [...l.explorerTabs, id],
    explorerTab: id,
  }))
}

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

export function moveProject(ids: string[], id: string, index: number): void {
  const rest = ids.filter((x) => x !== id)
  rest.splice(Math.max(0, Math.min(index, rest.length)), 0, id)
  useLayout.setState((l) => ({
    projectOrder: [...rest, ...l.projectOrder.filter((x) => x !== id && !ids.includes(x))],
  }))
}

export function setOrganize(patch: Partial<Organize>): void {
  useLayout.setState((l) => ({ organize: { ...l.organize, ...patch } }))
}

const newGroupId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const groups = (): UserGroup[] => useApp.getState().sidebarGroups

export function addGroup(name: string, agentId?: string): string {
  const id = newGroupId()
  saveSidebarGroups([...groups(), { id, name }])
  if (agentId) setAgentGroup(agentId, id)
  return id
}

export function renameGroup(id: string, name: string): void {
  saveSidebarGroups(groups().map((g) => (g.id === id ? { ...g, name } : g)))
}

export function removeGroup(id: string): void {
  saveSidebarGroups(groups().filter((g) => g.id !== id))
  useLayout.setState((l) => ({ collapsed: l.collapsed.filter((k) => k !== `group:${id}`) }))
}

export function moveGroup(id: string, to: number): void {
  const list = [...groups()]
  const at = list.findIndex((g) => g.id === id)
  if (at < 0 || to < 0 || to >= list.length || to === at) return
  list.splice(to, 0, ...list.splice(at, 1))
  saveSidebarGroups(list)
}

export { setAgentGroup as setGroup }
