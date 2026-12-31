import { PanelBottom, PanelRight } from 'lucide-react'
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { OpenPane, settlePanes, SplitHandle } from '@/components/split-handle'
import { ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable'
import { t } from '@/i18n'
import type { Workspace } from '@aries/core/model'
import { type PanelDef, useRegistry } from '@/lib/registry'
import { conversationTitle } from '@aries/core/sidebar'
import { useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { EXPLORER_FITS, EXPLORER_MIN, toggleExplorer, togglePanel, useLayout } from '@/store/layout'
import { AgentTools } from './agent/AgentTools'
import { AgentView, DraftAgentView } from './agent/AgentView'
import { Explorer } from './Explorer'
import {
  dismissSummaryOutside,
  resetSummaryPeek,
  SessionInspectorCard,
  SessionInspectorTrigger,
  SUMMARY_PIN_RESERVE,
  summaryDisplayMode,
  syncSummaryPaneWidth,
  toggleSummary,
  useSummaryLayout,
} from './orchestration'
import { TabStrip, useHasTabs, useWorkspacePane } from './tabs'
import { TitleMenu } from './TitleMenu'
import { UsageSummary } from './UsageSummary'

function HeaderItems({ workspace, slot }: { workspace: Workspace; slot: 'branch' | 'actions' }) {
  const items = useRegistry((s) => s.headerItems).filter((h) => h.slot === slot)
  return items.map(({ id, component: Item }) => <Item key={id} workspace={workspace} />)
}

const EXPLORER_FITS_QUERY = `(min-width: ${EXPLORER_FITS}px)`

export function useFitsExplorer(): boolean {
  const [fits, setFits] = useState(() =>
    typeof window === 'undefined'
      ? true
      : window.matchMedia
        ? window.matchMedia(EXPLORER_FITS_QUERY).matches
        : window.innerWidth >= EXPLORER_FITS,
  )
  useEffect(() => {
    if (typeof window === 'undefined') return
    if (window.matchMedia) {
      const mq = window.matchMedia(EXPLORER_FITS_QUERY)
      const onChange = (e: MediaQueryListEvent) => setFits(e.matches)
      setFits(mq.matches)
      mq.addEventListener('change', onChange)
      return () => mq.removeEventListener('change', onChange)
    }
    const onResize = () => setFits(window.innerWidth >= EXPLORER_FITS)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  return fits
}

function HeaderButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="no-drag flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground [&>svg]:size-(--icon-md)"
    >
      {children}
    </button>
  )
}

function useBottomPanel(): PanelDef | undefined {
  const panels = useRegistry((s) => s.panels)
  const bottom = useLayout((l) => l.bottom)
  return panels.find((p) => p.id === bottom && p.placement === 'bottom')
}

export function WorkspaceView({ workspaceId, agentId }: { workspaceId: string; agentId?: string }) {
  const workspace = useApp((s) => s.workspaces[workspaceId])
  const agent = useApp((s) => (agentId ? s.agents[agentId] : undefined))
  const drafting = useApp((s) => s.drafting === workspaceId)
  const explorerOpen = useLayout((l) => l.explorerOpen)
  const bottomPanel = useBottomPanel()
  const Bottom = bottomPanel?.component
  const terminal = useRegistry((s) => s.panels.find((p) => p.placement === 'bottom'))
  const fits = useFitsExplorer()
  const showUsage = useSettings((s) => s.usageSummary)
  const showExplorer = fits && explorerOpen
  const rightWidth = useLayout((l) => l.rightWidth)
  const bottomHeight = useLayout((l) => l.bottomHeight)
  const pane = useWorkspacePane(workspace)
  const hasTabs = useHasTabs(workspace)
  const conversationPaneRef = useRef<HTMLDivElement>(null)
  const summaryTriggerRef = useRef<HTMLButtonElement>(null)
  const summaryMode = useSummaryLayout(summaryDisplayMode)
  const hasWorkspace = !!workspace

  useLayoutEffect(() => {
    if (!hasWorkspace) return
    const el = conversationPaneRef.current
    if (!el) return
    const measure = () => syncSummaryPaneWidth(el.getBoundingClientRect().width)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [hasWorkspace])

  useEffect(() => {
    resetSummaryPeek()
    return () => resetSummaryPeek()
  }, [workspaceId, agentId])

  if (!workspace) return null
  const title =
    !drafting && agent && !pane ? conversationTitle(agent) : workspace.name || workspace.branch || workspace.projectName
  const activeAgent = !drafting ? agent : undefined

  return (
    <div className="flex h-full min-w-0 flex-col" data-testid="workspace">
      <ResizablePanelGroup orientation="vertical" className="min-h-0 flex-1" onLayoutChanged={settlePanes}>
        <ResizablePanel id="workspace-pane" minSize={200}>
          <ResizablePanelGroup orientation="horizontal" onLayoutChanged={settlePanes}>
            <ResizablePanel id="conversation-pane" minSize={360}>
              <div ref={conversationPaneRef} className="flex h-full min-w-0 flex-col">
                <header
                  className="drag flex h-10 shrink-0 items-center gap-1.5 overflow-hidden border-b pr-3 pl-[calc(var(--titlebar-inset,0px)+1rem)]"
                  data-testid="workspace-header"
                >
                  <TitleMenu title={title} workspace={workspace} agent={activeAgent} />
                  <HeaderItems workspace={workspace} slot="branch" />
                  <div className="flex-1" />
                  {fits && showUsage && <UsageSummary agent={activeAgent} />}
                  {agent && !drafting && <AgentTools agentId={agent.id} />}
                  <SessionInspectorTrigger
                    agent={activeAgent}
                    open={summaryMode !== 'hidden'}
                    onToggle={toggleSummary}
                    triggerRef={summaryTriggerRef}
                  />
                  <div className="no-drag flex items-center gap-1 empty:hidden">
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
                {hasTabs && <TabStrip workspace={workspace} agentId={agentId} drafting={drafting} />}
                <div className="relative flex min-h-0 flex-1 flex-col">
                  <div
                    className="flex min-h-0 flex-1 flex-col transition-[padding-right] duration-150 ease-out"
                    style={summaryMode === 'pinned' ? { paddingRight: SUMMARY_PIN_RESERVE } : undefined}
                  >
                    {pane ??
                      (drafting || !agent ? (
                        <DraftAgentView workspaceId={workspaceId} />
                      ) : (
                        <AgentView key={agent.id} agent={agent} />
                      ))}
                  </div>
                  <SessionInspectorCard
                    workspace={workspace}
                    agent={activeAgent}
                    mode={summaryMode}
                    triggerRef={summaryTriggerRef}
                    onDismissOutside={dismissSummaryOutside}
                  />
                </div>
              </div>
            </ResizablePanel>
            {showExplorer && (
              <>
                <SplitHandle data-testid="explorer-edge" />
                <OpenPane
                  id="explorer-pane"
                  size={rightWidth}
                  minSize={EXPLORER_MIN}
                  collapsible
                  collapsedThreshold={60}
                  groupResizeBehavior="preserve-pixel-size"
                  onSize={(rightWidth) => useLayout.setState({ rightWidth })}
                  onClose={toggleExplorer}
                >
                  <Explorer workspace={workspace} />
                </OpenPane>
              </>
            )}
          </ResizablePanelGroup>
        </ResizablePanel>
        {Bottom && bottomPanel && (
          <>
            <SplitHandle data-testid="bottom-edge" />
            <OpenPane
              id="bottom-pane"
              size={bottomHeight}
              minSize={120}
              maxSize="70%"
              collapsible
              collapsedThreshold={60}
              groupResizeBehavior="preserve-pixel-size"
              onSize={(bottomHeight) => useLayout.setState({ bottomHeight })}
              onClose={() => togglePanel(bottomPanel.id, 'bottom')}
            >
              <Bottom workspace={workspace} />
            </OpenPane>
          </>
        )}
      </ResizablePanelGroup>
    </div>
  )
}
