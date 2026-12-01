// A workspace, as the NSH app's (`ui/desktop/workspace.rs`): its column
// (the header in the title bar's height, the conversation or a new one)
// beside the explorer, which reaches up into the title bar; the terminals
// under both, the window's whole width. The conversations themselves are
// rows of the sidebar, not tabs.

import { PanelBottom, PanelRight } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { ResizeHandle } from '@/components/ui/resize'
import { t } from '@/i18n'
import type { Workspace } from '@/lib/model'
import { useRegistry } from '@/lib/registry'
import { conversationTitle } from '@/lib/sidebar'
import { useApp } from '@/store/app'
import { toggleExplorer, togglePanel, useLayout } from '@/store/layout'
import { AgentTools } from './agent/AgentTools'
import { AgentView, DraftAgentView } from './agent/AgentView'
import { Explorer } from './Explorer'
import { TabStrip, useHasTabs, useWorkspacePane } from './tabs'

/** Below this the window has no room for the explorer. */
const EXPLORER_FITS = 900

/** What feature modules put in the header (`registerHeaderItem`). */
function HeaderItems({ workspace, slot }: { workspace: Workspace; slot: 'branch' | 'actions' }) {
  const items = useRegistry((s) => s.headerItems).filter((h) => h.slot === slot)
  return items.map(({ id, component: Item }) => <Item key={id} workspace={workspace} />)
}

export function useWindowWidth(): number {
  const [width, setWidth] = useState(window.innerWidth)
  useEffect(() => {
    const on = () => setWidth(window.innerWidth)
    window.addEventListener('resize', on)
    return () => window.removeEventListener('resize', on)
  }, [])
  return width
}

function HeaderButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="no-drag flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground [&>svg]:size-4"
    >
      {children}
    </button>
  )
}

/** The bottom panel (the terminals), under the workspace's column and the explorer. */
function BottomPanel({ workspace }: { workspace: Workspace }) {
  const panels = useRegistry((s) => s.panels)
  const bottom = useLayout((l) => l.bottom)
  const height = useLayout((l) => l.bottomHeight)
  const panel = panels.find((p) => p.id === bottom && p.placement === 'bottom')
  if (!panel) return null
  const Panel = panel.component
  return (
    <div className="relative shrink-0 border-t" style={{ height }}>
      <ResizeHandle
        axis="y"
        invert
        size={height}
        min={120}
        max={Math.max(160, window.innerHeight - 220)}
        onResize={(bottomHeight) => useLayout.setState({ bottomHeight })}
        className="-top-0.5"
      />
      <Panel workspace={workspace} />
    </div>
  )
}

export function WorkspaceView({ workspaceId, agentId }: { workspaceId: string; agentId?: string }) {
  const workspace = useApp((s) => s.workspaces[workspaceId])
  const agent = useApp((s) => (agentId ? s.agents[agentId] : undefined))
  const drafting = useApp((s) => s.drafting === workspaceId)
  const explorerOpen = useLayout((l) => l.explorerOpen)
  const terminal = useRegistry((s) => s.panels.find((p) => p.placement === 'bottom'))
  const fits = useWindowWidth() >= EXPLORER_FITS
  const showExplorer = fits && explorerOpen
  // A file or a diff, as tabs beside the conversation (`features/tabs`).
  const pane = useWorkspacePane(workspace)
  const hasTabs = useHasTabs(workspace)

  if (!workspace) return null
  // The open conversation's name, as its row in the sidebar has it; the workspace's while none is open (or a file or diff shows).
  const title = !drafting && agent && !pane ? conversationTitle(agent) : workspace.name || workspace.branch || workspace.projectName

  return (
    <div className="flex h-full min-w-0 flex-col" data-testid="workspace">
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <header
            className="drag flex h-10 shrink-0 items-center gap-2 border-b pr-3 pl-[calc(var(--titlebar-inset,0px)+1rem)]"
            data-testid="workspace-header"
          >
            <span className="min-w-0 shrink truncate text-[14px] font-medium">{title}</span>
            <HeaderItems workspace={workspace} slot="branch" />
            <div className="flex-1" />
            {/* The open conversation's state and actions (the NSH app's `agent_tools`). */}
            {agent && !drafting && <AgentTools agent={agent} />}
            <div className="no-drag flex items-center gap-1">
              <HeaderItems workspace={workspace} slot="actions" />
            </div>
            {terminal && (
              <HeaderButton label={t('Toggle terminal  ⌃`')} onClick={() => togglePanel(terminal.id, 'bottom')}>
                <PanelBottom />
              </HeaderButton>
            )}
            {fits && !explorerOpen && (
              <HeaderButton label={t('Toggle explorer')} onClick={toggleExplorer}>
                <PanelRight />
              </HeaderButton>
            )}
          </header>
          <div className="flex min-h-0 flex-1 flex-col">
            {hasTabs && <TabStrip workspace={workspace} agentId={agentId} drafting={drafting} />}
            {pane ?? (drafting || !agent ? <DraftAgentView workspaceId={workspaceId} /> : <AgentView key={agent.id} agent={agent} />)}
          </div>
        </div>
        {showExplorer && <Explorer workspace={workspace} />}
      </div>
      <BottomPanel workspace={workspace} />
    </div>
  )
}
