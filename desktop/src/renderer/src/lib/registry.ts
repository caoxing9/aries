import type { ComponentType, ReactNode } from 'react'
import { create } from 'zustand'
import type { Workspace } from '@aries/core/model'

export interface PageDef {
  id: string
  label: string
  icon: ReactNode
  component: ComponentType<{ params?: Record<string, string> }>
  sidebarOrder?: number
}

export interface PanelDef {
  id: string
  label: string
  icon: ReactNode
  placement: 'right' | 'bottom'
  order: number
  component: ComponentType<{ workspace: Workspace; tab?: string }>
  badge?: ComponentType<{ workspace: Workspace }>
  tabLabel?: ComponentType<{ workspace: Workspace; tab?: string }>
  multiple?: boolean
  ephemeral?: boolean
  shortcut?: string
}

export interface CommandDef {
  id: string
  label: string
  group?: string
  shortcut?: string
  keywords?: string[]
  run: () => void
  when?: () => boolean
}

export interface HeaderItemDef {
  id: string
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
