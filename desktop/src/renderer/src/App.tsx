// The desktop shell, as the NSH app's (`ui/desktop/mod.rs`): the sidebar
// flush with the window (the traffic lights on it), its edge dragging its
// width (far enough in, it folds away), the main surface beside it with its
// notices, the sidebar toggle over the title bar, and "Press ⌘Q again to
// quit" over the middle of the window.

import { SquarePen } from 'lucide-react'
import { type PointerEvent, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { t } from '@/i18n'
import { useRegistry } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { SIDEBAR_MIN, setSidebarWidth, toggleSidebar, useLayout } from '@/store/layout'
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

/** The sidebar's edge: dragging it sets the width; dragged far enough in, the sidebar folds away. */
function SidebarEdge() {
  const width = useLayout((l) => l.sidebarWidth)
  const start = useRef<{ x: number; width: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const fold = SIDEBAR_MIN - 60
  const down = (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    start.current = { x: e.clientX, width }
    setDragging(true)
  }
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (!start.current) return
    const w = start.current.width + (e.clientX - start.current.x)
    if (w >= fold) setSidebarWidth(w)
  }
  const up = (e: PointerEvent<HTMLDivElement>) => {
    const s = start.current
    start.current = null
    setDragging(false)
    if (s && s.width + (e.clientX - s.x) < fold) {
      setSidebarWidth(s.width)
      toggleSidebar()
    }
  }
  return (
    <div
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      data-testid="sidebar-edge"
      className="no-drag group absolute top-0 -right-[5px] bottom-0 z-20 flex w-2 cursor-col-resize items-center justify-center"
    >
      <div className={cn('h-9 w-0.5 rounded-[1px] transition-colors group-hover:bg-primary/50', dragging && 'bg-primary/90')} />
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
  const sidebarWidth = useLayout((l) => l.sidebarWidth)
  const sidebarHidden = useLayout((l) => l.sidebarHidden)
  const titlebarInset = useTitlebarInset()
  useEffect(startClient, [])
  useShortcuts()
  return (
    // `--titlebar-inset`: what a header at the window's top-left leaves for
    // the traffic lights and the toggle beside them when the sidebar is hidden.
    <div className="flex h-full" style={{ '--titlebar-inset': `${titlebarInset}px` } as React.CSSProperties}>
      {!sidebarHidden && (
        <div className="relative shrink-0 border-r border-sidebar-border/70" style={{ width: sidebarWidth }}>
          <Sidebar />
          <SidebarEdge />
        </div>
      )}
      {/* Opaque: the window is translucent only where the sidebar is. */}
      <main className="relative flex min-w-0 flex-1 flex-col bg-background">
        <div className="min-h-0 flex-1">
          {view.kind === 'workspace' ? (
            <WorkspaceView workspaceId={view.workspaceId} agentId={view.agentId} />
          ) : view.kind === 'page' ? (
            <Page id={view.page} params={view.params} />
          ) : view.kind === 'new' ? (
            <NewWorkspace projectId={view.projectId} scoped={view.scoped} />
          ) : (
            <Home />
          )}
        </div>
        <NoticeBar />
      </main>
      <TitlebarControls />
      <Overlays />
      <FrameDialogs />
      <ReportIssueDialog />
      <QuitHint />
    </div>
  )
}
