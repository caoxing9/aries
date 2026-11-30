import { CircleAlert, RefreshCw, X } from 'lucide-react'
import { useEffect } from 'react'
import { Button } from '@/components/ui/button'
import { ResizeHandle } from '@/components/ui/resize'
import { useLayout } from '@/store/layout'
import { useRegistry } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { NewWorkspace } from '@/features/NewWorkspace'
import { Sidebar } from '@/features/Sidebar'
import { WorkspaceView } from '@/features/WorkspaceView'
import { SIDEBAR_MIN_WIDTH, TitlebarControls, useTitlebarInset } from '@/features/shell/TitlebarControls'
import { client, dismissNotice, draftAgent, showNewWorkspace, startClient, useApp } from '@/store/app'

function ConnectionBanner() {
  const conn = useApp((s) => s.conn)
  if (conn.status === 'open' || (conn.status === 'connecting' && conn.attempt === 0)) return null
  const error = conn.status === 'closed' ? conn.error : conn.error
  return (
    <div className="flex items-center gap-2 border-b border-warning/30 bg-warning/10 py-2 pr-4 pl-[calc(var(--titlebar-inset,0px)+1rem)] text-[12.5px]">
      <CircleAlert className="size-4 shrink-0 text-warning" />
      <span className="min-w-0 flex-1 truncate">
        {conn.status === 'connecting' ? 'Connecting to the service…' : 'Not connected to the service'}
        {error && <span className="text-muted-foreground"> · {error}</span>}
      </span>
      <Button size="sm" variant="outline" onClick={() => client.reconnect()}>
        <RefreshCw />
        Retry
      </Button>
    </div>
  )
}

function Notices() {
  const notices = useApp((s) => s.notices)
  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-[360px] flex-col gap-2">
      {notices.map((n) => (
        <div
          key={n.id}
          className={cn(
            'pointer-events-auto flex items-start gap-2 rounded-lg border bg-popover px-3 py-2.5 text-[13px] shadow-lg',
            n.tone === 'error' && 'border-destructive/40',
          )}
        >
          {n.tone === 'error' && <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />}
          <span className="selectable min-w-0 flex-1 break-words">{n.message}</span>
          <button type="button" onClick={() => dismissNotice(n.id)} className="text-muted-foreground hover:text-foreground">
            <X className="size-3.5" />
          </button>
        </div>
      ))}
    </div>
  )
}

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return
      const view = useApp.getState().view
      if (e.key === 'n' && !e.shiftKey) {
        e.preventDefault()
        showNewWorkspace()
      } else if (e.key === 't' && !e.shiftKey && view.kind === 'workspace') {
        e.preventDefault()
        draftAgent(view.workspaceId)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

function Page({ id, params }: { id: string; params?: Record<string, string> }) {
  const page = useRegistry((s) => s.pages.find((p) => p.id === id))
  if (!page) return null
  const Component = page.component
  return <Component params={params} />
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
    // the traffic lights and the controls beside them when the sidebar is hidden.
    <div className="flex h-full" style={{ '--titlebar-inset': `${titlebarInset}px` } as React.CSSProperties}>
      {!sidebarHidden && (
        <div className="relative shrink-0 border-r border-sidebar-border" style={{ width: sidebarWidth }}>
          <Sidebar />
          <ResizeHandle
            axis="x"
            size={sidebarWidth}
            min={SIDEBAR_MIN_WIDTH}
            max={420}
            onResize={(width) => useLayout.setState({ sidebarWidth: width })}
            className="-right-0.5"
          />
        </div>
      )}
      {/* Opaque: the window is translucent only where the sidebar is. */}
      <main className="flex min-w-0 flex-1 flex-col bg-background">
        <ConnectionBanner />
        <div className="min-h-0 flex-1">
          {view.kind === 'workspace' ? (
            <WorkspaceView workspaceId={view.workspaceId} agentId={view.agentId} />
          ) : view.kind === 'page' ? (
            <Page id={view.page} params={view.params} />
          ) : (
            <NewWorkspace projectId={view.kind === 'new' ? view.projectId : undefined} />
          )}
        </div>
      </main>
      <TitlebarControls />
      <Notices />
    </div>
  )
}
