import { Check, PanelRight, Plus, SquareTerminal, X } from 'lucide-react'
import { type ReactNode, useRef } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t } from '@/i18n'
import type { Workspace } from '@aries/core/model'
import { type PanelDef, useRegistry } from '@/lib/registry'
import { cn } from '@/lib/utils'
import {
  closeExplorerTab,
  newPanelTab,
  panelOfTab,
  showExplorerTab,
  toggleExplorer,
  togglePanel,
  useLayout,
} from '@/store/layout'

const ORDER = ['workers', 'artifacts', 'changes', 'browser', 'pull-request', 'files']
const BROWSER_PANEL_ID = 'browser'
const MAX_ACTIVE_BROWSERS = 6

export function selectActiveBrowserTabs(
  openedBrowserTabs: string[],
  activeTab: string | null,
  recent: string[],
  limit = MAX_ACTIVE_BROWSERS,
): string[] {
  const openSet = new Set(openedBrowserTabs)
  const next = recent.filter((t) => openSet.has(t))
  if (activeTab && openSet.has(activeTab)) {
    const idx = next.indexOf(activeTab)
    if (idx >= 0) next.splice(idx, 1)
    next.unshift(activeTab)
  }
  return next.slice(0, limit)
}
const rank = (p: PanelDef) => {
  const i = ORDER.indexOf(p.id)
  return i < 0 ? ORDER.length + p.order / 1000 : i
}

export function useRightPanels(): PanelDef[] {
  const panels = useRegistry((s) => s.panels)
  return panels.filter((p) => p.placement === 'right').sort((a, b) => rank(a) - rank(b))
}

const openPanelTab = (p: PanelDef) => showExplorerTab(p.multiple ? newPanelTab(p.id) : p.id)

function useTerminalPanel(): PanelDef | undefined {
  return useRegistry((s) => s.panels.find((p) => p.placement === 'bottom'))
}

function PanelTab({
  panel,
  tab,
  workspace,
  on,
  suspended,
}: {
  panel: PanelDef
  tab: string
  workspace: Workspace
  on: boolean
  suspended?: boolean
}) {
  const TabLabel = panel.tabLabel
  return (
    <div
      className={cn(
        'no-drag group flex h-7 min-w-0 shrink items-center gap-1 rounded-lg pr-1 pl-2 transition-colors hover:bg-accent',
        on && 'bg-accent',
      )}
      data-suspended={suspended || undefined}
    >
      <button
        type="button"
        aria-label={t(panel.label)}
        onClick={() => showExplorerTab(tab)}
        className="min-w-0 truncate text-left"
      >
        <span
          className={cn(
            'text-xs font-medium',
            on ? 'text-foreground' : suspended ? 'text-muted-foreground/55' : 'text-muted-foreground',
          )}
        >
          {TabLabel ? <TabLabel workspace={workspace} tab={tab} /> : t(panel.label)}
        </span>
      </button>
      <button
        type="button"
        aria-label={t('Close')}
        onClick={() => closeExplorerTab(tab)}
        className={cn(
          'flex size-[18px] shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-foreground/10',
          on ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
        )}
      >
        <X className="size-(--icon-xs)" />
      </button>
    </div>
  )
}

function AddMenu({ panels }: { panels: PanelDef[] }) {
  const tabs = useLayout((l) => l.explorerTabs)
  const terminal = useTerminalPanel()
  const picked = useRef(false)
  const opened = new Set(tabs.map(panelOfTab))
  const shown = panels.filter((p) => !p.ephemeral || opened.has(p.id))
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('Open a panel')}
          title={t('Open a panel')}
          className="no-drag flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Plus className="size-(--icon-md)" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="min-w-52"
        onCloseAutoFocus={(event) => {
          if (!picked.current) return
          picked.current = false
          event.preventDefault()
        }}
      >
        {shown.map((p) => (
          <DropdownMenuItem
            key={p.id}
            onSelect={() => {
              picked.current = true
              openPanelTab(p)
            }}
          >
            <span className="flex [&>svg]:size-(--icon-md)">{p.icon}</span>
            <span className="flex-1">{t(p.label)}</span>
            {!p.multiple && opened.has(p.id) && <Check className="size-(--icon-md)" />}
            {p.shortcut && <DropdownMenuShortcut>{p.shortcut}</DropdownMenuShortcut>}
          </DropdownMenuItem>
        ))}
        {terminal && (
          <DropdownMenuItem
            onSelect={() => {
              picked.current = true
              togglePanel(terminal.id, 'bottom')
            }}
          >
            <SquareTerminal className="size-(--icon-md)" />
            <span className="flex-1">{t(terminal.label)}</span>
            {terminal.shortcut && <DropdownMenuShortcut>{terminal.shortcut}</DropdownMenuShortcut>}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function LauncherRow({
  icon,
  label,
  keys,
  extra,
  onClick,
}: {
  icon: ReactNode
  label: string
  keys?: string
  extra?: ReactNode
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="flex h-9 w-full items-center gap-3 rounded-lg px-3 text-left transition-colors hover:bg-accent [&>svg]:size-(--icon-md)"
    >
      <span className="flex text-muted-foreground [&>svg]:size-(--icon-md)">{icon}</span>
      <span className="text-base text-foreground">{label}</span>
      {extra}
      <span className="flex-1" />
      {keys && <span className="text-xs text-muted-foreground/70">{keys}</span>}
    </button>
  )
}

function Launcher({ panels, workspace }: { panels: PanelDef[]; workspace: Workspace }) {
  const terminal = useTerminalPanel()
  const visible = panels.filter((p) => !p.ephemeral)
  return (
    <div className="absolute inset-0 flex flex-col justify-center px-4 pb-12" data-testid="explorer-launcher">
      <div className="mx-auto flex w-full max-w-[320px] flex-col gap-0.5">
        {visible.map((p) => {
          const Badge = p.badge
          return (
            <LauncherRow
              key={p.id}
              icon={p.icon}
              label={t(p.label)}
              keys={p.shortcut}
              extra={Badge && <Badge workspace={workspace} />}
              onClick={() => openPanelTab(p)}
            />
          )
        })}
        {terminal && (
          <LauncherRow
            icon={<SquareTerminal />}
            label={t(terminal.label)}
            keys={terminal.shortcut}
            onClick={() => togglePanel(terminal.id, 'bottom')}
          />
        )}
      </div>
    </div>
  )
}

export function Explorer({ workspace }: { workspace: Workspace }) {
  const panels = useRightPanels()
  const tabs = useLayout((l) => l.explorerTabs)
  const tab = useLayout((l) => l.explorerTab)
  const opened = tabs.flatMap((id) => {
    const panel = panels.find((p) => p.id === panelOfTab(id))
    return panel ? [{ tab: id, panel }] : []
  })
  const shown = opened.find((o) => o.tab === tab)
  const openedBrowserTabs = opened.filter((o) => o.panel.id === BROWSER_PANEL_ID).map((o) => o.tab)
  const recentBrowsersRef = useRef<string[]>([])
  const activeBrowserTabs = selectActiveBrowserTabs(
    openedBrowserTabs,
    shown?.panel.id === BROWSER_PANEL_ID ? shown.tab : null,
    recentBrowsersRef.current,
    MAX_ACTIVE_BROWSERS,
  )
  recentBrowsersRef.current = activeBrowserTabs
  const activeBrowserSet = new Set(activeBrowserTabs)
  const mounted = opened.filter((o) => (o.panel.id === BROWSER_PANEL_ID ? activeBrowserSet.has(o.tab) : true))
  return (
    <div className="relative flex h-full flex-col bg-background" data-testid="explorer">
      <div className="drag flex h-10 shrink-0 items-center gap-0.5 px-2">
        <div className="flex min-w-0 shrink items-center gap-0.5">
          {opened.map((o) => (
            <PanelTab
              key={o.tab}
              panel={o.panel}
              tab={o.tab}
              workspace={workspace}
              on={o.tab === shown?.tab}
              suspended={o.panel.id === BROWSER_PANEL_ID && !activeBrowserSet.has(o.tab)}
            />
          ))}
        </div>
        <AddMenu panels={panels} />
        <div className="flex-1" />
        <button
          type="button"
          aria-label={t('Toggle explorer')}
          title={t('Toggle explorer')}
          onClick={toggleExplorer}
          className="no-drag flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <PanelRight className="size-(--icon-md)" />
        </button>
      </div>
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {!shown && <Launcher panels={panels} workspace={workspace} />}
        {mounted.map((o) => {
          const Panel = o.panel.component
          const isShown = o.tab === shown?.tab
          return (
            <div
              key={o.tab}
              className={cn('absolute inset-0 flex flex-col', !isShown && 'pointer-events-none invisible')}
              data-panel={o.panel.id}
            >
              <Panel workspace={workspace} tab={o.tab} />
            </div>
          )
        })}
      </div>
    </div>
  )
}
