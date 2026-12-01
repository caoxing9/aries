// The desktop shell, as the NSH app's (`ui/desktop/mod.rs`): the sidebar
// flush with the window (the traffic lights on it), its edge dragging its
// width (far enough in, it folds away), the main surface beside it with its
// notices, the sidebar toggle over the title bar, and "Press ⌘Q again to
// quit" over the middle of the window.

import { SquarePen } from 'lucide-react'
import { useEffect } from 'react'
import { Button } from '@/components/ui/button'
import { t } from '@/i18n'
import { useRegistry } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { SIDEBAR_MAX, SIDEBAR_MIN, setSidebarWidth, toggleSidebar, useLayout } from '@/store/layout'
import { ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable'
import { OpenPane, settlePanes, SplitHandle } from '@/components/split-handle'
import { NewWorkspace } from '@/features/NewWorkspace'
import { Sidebar } from '@/features/Sidebar'
import { WorkspaceView } from '@/features/WorkspaceView'
import { FrameDialogs } from '@/features/shell/dialogs'
import { ReportIssueDialog } from '@/features/shell/Feedback'
import { useQuitHint } from '@/features/shell/frame'
import { Mark } from '@/features/shell/Mark'
import { NoticeBar } from '@/features/shell/Notices'
import { TitlebarControls, useTitlebarInset } from '@/features/shell/TitlebarControls'
import { showNewWorkspace, startClient, useApp } from '@/store/app'
import { Overlays, useShortcuts } from '@/features/pages'

function Page({ id, params }: { id: string; params?: Record<string, string> }) {
  const page = useRegistry((s) => s.pages.find((p) => p.id === id))
  if (!page) return null
  const Component = page.component
  return <Component params={params} />
}

/**
 * The main surface with no workspace open: empty until the workspace open
 * last was looked for (then the new conversation opens by itself); not
 * connected, the mark and the one way forward.
 */
function Home() {
  const settled = useApp((s) => s.conn.status !== 'open' || (s.loaded && Object.keys(s.workspaces).length === 0))
  return (
    <div className="flex h-full flex-col">
      <div className="drag h-10 shrink-0" />
      <div className="flex flex-1 flex-col items-center justify-center gap-6 pb-8">
        {settled && (
          <>
            <Mark size={72} />
            <Button onClick={() => showNewWorkspace()}>
              <SquarePen />
              {t('New workspace')}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}

function QuitHint() {
  const hint = useQuitHint((s) => s.hint)
  return (
    <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center">
      <div
        className={cn(
          'rounded-[12px] border bg-popover/90 px-6 py-4 text-[16px] font-semibold text-foreground shadow-lg backdrop-blur-xl transition-opacity',
          hint ? 'opacity-100' : 'opacity-0',
        )}
      >
        {hint ? t(hint) : ''}
      </div>
    </div>
  )
}

export function App() {
  const view = useApp((s) => s.view)
  const sidebarHidden = useLayout((l) => l.sidebarHidden)
  const sidebarWidth = useLayout((l) => l.sidebarWidth)
  const titlebarInset = useTitlebarInset()
  useEffect(startClient, [])
  useShortcuts()
  return (
    // `--titlebar-inset`: what a header at the window's top-left leaves for
    // the traffic lights and the toggle beside them when the sidebar is hidden.
    <div className="h-full" style={{ '--titlebar-inset': `${titlebarInset}px` } as React.CSSProperties}>
      <ResizablePanelGroup orientation="horizontal" className="h-full" onLayoutChanged={settlePanes}>
        {!sidebarHidden && (
          <>
            {/* Its width kept as the window resizes; dragged 60px past its least, it folds away. */}
            <OpenPane
              id="sidebar-pane"
              size={sidebarWidth}
              minSize={SIDEBAR_MIN}
              maxSize={SIDEBAR_MAX}
              collapsible
              collapsedThreshold={60}
              groupResizeBehavior="preserve-pixel-size"
              onSize={setSidebarWidth}
              onClose={toggleSidebar}
              className="relative"
            >
              <Sidebar />
            </OpenPane>
            <SplitHandle data-testid="sidebar-edge" className="bg-sidebar-border/70" />
          </>
        )}
        <ResizablePanel id="main-pane" minSize={420}>
          {/* Opaque: the window is translucent only where the sidebar is. */}
          <main className="relative flex h-full min-w-0 flex-1 flex-col bg-background">
            <div className="min-h-0 flex-1">
              {view.kind === 'workspace' ? (
                <WorkspaceView workspaceId={view.workspaceId} agentId={view.agentId} />
              ) : view.kind === 'page' ? (
                <Page id={view.page} params={view.params} />
              ) : view.kind === 'new' ? (
                <NewWorkspace projectId={view.projectId} />
              ) : (
                <Home />
              )}
            </div>
            <NoticeBar />
          </main>
        </ResizablePanel>
      </ResizablePanelGroup>
      <TitlebarControls />
      <Overlays />
      <FrameDialogs />
      <ReportIssueDialog />
      <QuitHint />
    </div>
  )
}
