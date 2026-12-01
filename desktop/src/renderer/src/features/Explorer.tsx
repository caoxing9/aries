// The explorer beside a workspace, the right sidebar (the NSH app's
// `ui/desktop/explorer.rs`): the panels opened in it as tabs, "+" for
// another, its own toggle; none opened, a launcher listing what it can show
// with their shortcuts. The panels are the registry's `placement: 'right'`
// ones (Changes, Files, and the conversation's Artifacts and Browser); the
// frame only chooses which shows. Those opened stay mounted, hidden while
// another shows, so each keeps its state and scroll.

import { Check, PanelRight, Plus, SquareTerminal, X } from 'lucide-react'
import { type PointerEvent, type ReactNode, useRef, useState } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t } from '@/i18n'
import type { Workspace } from '@/lib/model'
import { type PanelDef, useRegistry } from '@/lib/registry'
import { cn } from '@/lib/utils'
import {
  closeExplorerTab,
  EXPLORER_MAX,
  EXPLORER_MIN,
  showExplorerTab,
  toggleExplorer,
  togglePanel,
  useLayout,
} from '@/store/layout'

/** The NSH app's order: Artifacts, Changes, Browser, Files; others after them by their own order. */
const ORDER = ['artifacts', 'changes', 'browser', 'files']
const rank = (p: PanelDef) => {
  const i = ORDER.indexOf(p.id)
  return i < 0 ? ORDER.length + p.order / 1000 : i
}

export function useRightPanels(): PanelDef[] {
  const panels = useRegistry((s) => s.panels)
  return panels.filter((p) => p.placement === 'right').sort((a, b) => rank(a) - rank(b))
}

function useTerminalPanel(): PanelDef | undefined {
  return useRegistry((s) => s.panels.find((p) => p.placement === 'bottom'))
}

/** The explorer's edge: dragging it sets the width; dragged narrower than it may be, the explorer folds away. */
function EdgeHandle() {
  const width = useLayout((l) => l.rightWidth)
  const start = useRef<{ x: number; width: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const fold = EXPLORER_MIN - 60
  const down = (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    start.current = { x: e.clientX, width }
    setDragging(true)
  }
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (!start.current) return
    const w = start.current.width - (e.clientX - start.current.x)
    if (w >= fold) useLayout.setState({ rightWidth: Math.max(EXPLORER_MIN, Math.min(EXPLORER_MAX, w)) })
  }
  const up = (e: PointerEvent<HTMLDivElement>) => {
    const s = start.current
    start.current = null
    setDragging(false)
    if (s && s.width - (e.clientX - s.x) < fold) {
      useLayout.setState({ rightWidth: s.width })
      toggleExplorer()
    }
  }
  return (
    <div
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      className="no-drag group absolute top-0 bottom-0 -left-[5px] z-20 flex w-[10px] cursor-col-resize items-center justify-center"
    >
      <div className={cn('h-12 w-[3px] rounded-[1px] transition-colors group-hover:bg-primary/50', dragging && 'bg-primary/90')} />
    </div>
  )
}

function PanelTab({ panel, on }: { panel: PanelDef; on: boolean }) {
  return (
    <div
      className={cn(
        'no-drag group flex h-7 min-w-0 shrink items-center gap-1 rounded-lg pr-1 pl-2 transition-colors hover:bg-accent',
        on && 'bg-accent',
      )}
    >
      <button type="button" aria-label={t(panel.label)} onClick={() => showExplorerTab(panel.id)} className="min-w-0 truncate text-left">
        <span className={cn('text-[12px] font-medium', on ? 'text-foreground' : 'text-muted-foreground')}>{t(panel.label)}</span>
      </button>
      <button
        type="button"
        aria-label={t('Close')}
        onClick={() => closeExplorerTab(panel.id)}
        className={cn(
          'flex size-[18px] shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-foreground/10',
          on ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
        )}
      >
        <X className="size-3" />
      </button>
    </div>
  )
}

function AddMenu({ panels }: { panels: PanelDef[] }) {
  const tabs = useLayout((l) => l.explorerTabs)
  const terminal = useTerminalPanel()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('Open a panel')}
          title={t('Open a panel')}
          className="no-drag flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Plus className="size-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {panels.map((p) => (
          <DropdownMenuItem key={p.id} onSelect={() => showExplorerTab(p.id)}>
            <span className="flex [&>svg]:size-4">{p.icon}</span>
            <span className="flex-1">{t(p.label)}</span>
            {tabs.includes(p.id) && <Check className="size-4" />}
            {p.shortcut && <DropdownMenuShortcut>{p.shortcut}</DropdownMenuShortcut>}
          </DropdownMenuItem>
        ))}
        {terminal && (
          <DropdownMenuItem onSelect={() => togglePanel(terminal.id, 'bottom')}>
            <SquareTerminal className="size-4" />
            <span className="flex-1">{t(terminal.label)}</span>
            {terminal.shortcut && <DropdownMenuShortcut>{terminal.shortcut}</DropdownMenuShortcut>}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function LauncherRow({ icon, label, keys, extra, onClick }: { icon: ReactNode; label: string; keys?: string; extra?: ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="flex h-9 w-full items-center gap-3 rounded-lg px-3 text-left transition-colors hover:bg-accent [&>svg]:size-4"
    >
      <span className="flex text-muted-foreground [&>svg]:size-4">{icon}</span>
      <span className="text-[14px] text-foreground">{label}</span>
      {extra}
      <span className="flex-1" />
      {keys && <span className="text-[12px] text-muted-foreground/70">{keys}</span>}
    </button>
  )
}

/** Nothing opened: what the explorer can show, each a row with its shortcut. */
function Launcher({ panels, workspace }: { panels: PanelDef[]; workspace: Workspace }) {
  const terminal = useTerminalPanel()
  return (
    <div className="absolute inset-0 flex flex-col justify-center px-4 pb-12" data-testid="explorer-launcher">
      <div className="mx-auto flex w-full max-w-[320px] flex-col gap-0.5">
        {panels.map((p) => {
          const Badge = p.badge
          return (
            <LauncherRow
              key={p.id}
              icon={p.icon}
              label={t(p.label)}
              keys={p.shortcut}
              extra={Badge && <Badge workspace={workspace} />}
              onClick={() => showExplorerTab(p.id)}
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
  const width = useLayout((l) => l.rightWidth)
  const opened = tabs.map((id) => panels.find((p) => p.id === id)).filter((p): p is PanelDef => !!p)
  const shown = opened.find((p) => p.id === tab)
  return (
    <div className="relative flex h-full shrink-0 flex-col border-l bg-background" style={{ width }} data-testid="explorer">
      <EdgeHandle />
      {/* In the title bar's height, dragging the window: the panels opened, "+" for another, its own toggle. */}
      <div className="drag flex shrink-0 items-center gap-0.5 px-2 pt-2 pb-1">
        <div className="flex min-w-0 shrink items-center gap-0.5">
          {opened.map((p) => (
            <PanelTab key={p.id} panel={p} on={p.id === shown?.id} />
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
          <PanelRight className="size-4" />
        </button>
      </div>
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {!shown && <Launcher panels={panels} workspace={workspace} />}
        {opened.map((p) => {
          const Panel = p.component
          return (
            <div key={p.id} className={cn('absolute inset-0 flex flex-col', p.id !== shown?.id && 'invisible')} data-panel={p.id}>
              <Panel workspace={workspace} />
            </div>
          )
        })}
      </div>
    </div>
  )
}
