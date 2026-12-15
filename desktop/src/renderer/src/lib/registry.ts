// Where feature modules plug in: pages (History, Settings, …), workspace
// panels (Changes, Files, Terminal, …) and palette commands. A module
// registers at import time; `features/index.ts` imports them all.

import type { ComponentType, ReactNode } from 'react'
import { create } from 'zustand'
import type { Workspace } from '@aries/core/model'

export interface PageDef {
  id: string
  label: string
  icon: ReactNode
  component: ComponentType<{ params?: Record<string, string> }>
  /** Listed in the sidebar's top items, in this order (lower first). */
  sidebarOrder?: number
}

export interface PanelDef {
  id: string
  label: string
  icon: ReactNode
  /** `right`: the side panel beside the conversation; `bottom`: under it. */
  placement: 'right' | 'bottom'
  order: number
  /** `tab`: the explorer tab it is shown in (its id); one of several when `multiple`. */
  component: ComponentType<{ workspace: Workspace; tab?: string }>
  /** A count or note beside its name (Changes' `+12`). */
  badge?: ComponentType<{ workspace: Workspace }>
  /** Dynamic tab label shown in the explorer's tab strip instead of `t(label)`. */
  tabLabel?: ComponentType<{ workspace: Workspace; tab?: string }>
  /** Opened as many times as asked, each a tab of its own (`id:…`); "+" opens another. */
  multiple?: boolean
  /** Shown only once opened (omitted from the launcher and "+" menu while closed). */
  ephemeral?: boolean
  shortcut?: string
}

export interface CommandDef {
  id: string
  label: string
  group?: string
  /** Shown beside it, e.g. `⌘N`. The key itself is bound by whoever registers. */
  shortcut?: string
  keywords?: string[]
  run: () => void
  /** Offered only when this says so. */
  when?: () => boolean
}

/** Something in a workspace's header: git's branch menu, a pull request's badge. */
export interface HeaderItemDef {
  id: string
  /**
   * `branch`: in place of the plain branch chip beside the title; `actions`:
   * before the panel buttons; `composer`: in place of the plain branch under
   * the composer (where it says where the agent works).
   */
  slot: 'branch' | 'actions' | 'composer'
  order: number
  component: ComponentType<{ workspace: Workspace }>
}

interface Registry {
  pages: PageDef[]
  panels: PanelDef[]
  commands: CommandDef[]
  headerItems: HeaderItemDef[]
}

export const useRegistry = create<Registry>(() => ({ pages: [], panels: [], commands: [], headerItems: [] }))

const upsert = <T extends { id: string }>(list: T[], item: T): T[] => [...list.filter((x) => x.id !== item.id), item]

export function registerPage(page: PageDef): void {
  useRegistry.setState((s) => ({ pages: upsert(s.pages, page) }))
}

export function registerPanel(panel: PanelDef): void {
  useRegistry.setState((s) => ({ panels: upsert(s.panels, panel).sort((a, b) => a.order - b.order) }))
}

export function registerCommands(commands: CommandDef[]): void {
  useRegistry.setState((s) => ({ commands: commands.reduce(upsert, s.commands) }))
}

export function registerHeaderItem(item: HeaderItemDef): void {
  useRegistry.setState((s) => ({ headerItems: upsert(s.headerItems, item).sort((a, b) => a.order - b.order) }))
}
