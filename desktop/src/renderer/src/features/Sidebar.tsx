import { Archive, ChevronRight, FolderPlus, GitBranch, MoreHorizontal, Pencil, Pin, PinOff, Plus, Settings, SquarePen } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { PromptDialog } from '@/components/ui/prompt-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import type { Project, Workspace } from '@/lib/model'
import { useRegistry } from '@/lib/registry'
import { ago, cn } from '@/lib/utils'
import {
  archiveWorkspace,
  openWorkspace,
  pinWorkspace,
  renameWorkspace,
  showNewWorkspace,
  showPage,
  useApp,
} from '@/store/app'
import { UpdateButton } from './shell/UpdateButton'
import { openAddProject, ProjectMenu } from './pages'
import { StatusDot } from './StatusDot'

function workspaceTitle(w: Workspace): string {
  return w.name || w.branch || w.projectName || 'Workspace'
}

const newestFirst = (a: Workspace, b: Workspace) => b.activityAt.localeCompare(a.activityAt)

export function Sidebar() {
  const projects = useApp((s) => s.projects)
  const workspaces = useApp((s) => s.workspaces)
  const view = useApp((s) => s.view)
  const selected = view.kind === 'workspace' ? view.workspaceId : undefined

  const { pinned, groups } = useMemo(() => {
    const live = Object.values(workspaces).filter((w) => !w.archiving)
    const pinned = live.filter((w) => w.pinned).sort(newestFirst)
    const groups = Object.values(projects)
      .map((project) => ({
        project,
        workspaces: live.filter((w) => w.projectId === project.id && !w.pinned).sort(newestFirst),
      }))
      .sort((a, b) => (b.workspaces[0]?.activityAt ?? '').localeCompare(a.workspaces[0]?.activityAt ?? ''))
    return { pinned, groups }
  }, [projects, workspaces])

  return (
    <aside className="flex h-full w-full flex-col bg-sidebar text-sidebar-foreground">
      {/* The traffic lights and the controls beside them (`shell/TitlebarControls`) sit over its left. */}
      <div className="drag flex h-12 shrink-0 items-center justify-end gap-1 pr-2 pl-44">
        <Button variant="ghost"
          size="icon"
          className="no-drag text-muted-foreground"
          title="New workspace (⌘N)"
          onClick={() => showNewWorkspace()}
        >
          <SquarePen />
        </Button>
      </div>

      <nav className="scroll-thin flex-1 overflow-y-auto px-2 pb-3">
        <button
          type="button"
          onClick={() => showNewWorkspace()}
          className={cn(
            'mb-3 flex h-8 w-full items-center gap-2 rounded-md px-2 text-[13px] text-foreground/90 hover:bg-sidebar-accent',
            view.kind === 'new' && 'bg-sidebar-accent',
          )}
        >
          <Plus className="size-4 text-muted-foreground" />
          New workspace
        </button>

        <PageLinks />

        {pinned.length > 0 && (
          <Section title="Pinned">
            {pinned.map((w) => (
              <WorkspaceRow key={w.id} workspace={w} selected={w.id === selected} showProject />
            ))}
          </Section>
        )}

        <div className="flex h-7 items-center justify-between px-2 pt-1">
          <span className="text-[11.5px] font-medium text-muted-foreground">Projects</span>
          <Button variant="ghost" size="icon-xs" className="text-muted-foreground" title="Add project" onClick={() => openAddProject()}>
            <FolderPlus className="size-3.5" />
          </Button>
        </div>
        {groups.map(({ project, workspaces }) => (
          <ProjectGroup key={project.id} project={project} workspaces={workspaces} selected={selected} />
        ))}
        {groups.length === 0 && (
          <p className="px-2 py-3 text-[12.5px] leading-relaxed text-muted-foreground">
            Add a folder to start an agent in it.
          </p>
        )}
      </nav>

      <UpdateButton />
      <ConnectionFooter />
    </aside>
  )
}

/** The registered pages that ask to be listed (History, Schedules, …). */
function PageLinks() {
  const pages = useRegistry((s) => s.pages)
  const view = useApp((s) => s.view)
  const listed = pages.filter((p) => p.sidebarOrder !== undefined).sort((a, b) => a.sidebarOrder! - b.sidebarOrder!)
  if (listed.length === 0) return null
  return (
    <div className="-mt-2 mb-3 flex flex-col gap-px">
      {listed.map((page) => (
        <button
          key={page.id}
          type="button"
          onClick={() => showPage(page.id)}
          className={cn(
            'flex h-8 w-full items-center gap-2 rounded-md px-2 text-[13px] text-foreground/90 hover:bg-sidebar-accent [&_svg]:size-4 [&_svg]:text-muted-foreground',
            view.kind === 'page' && view.page === page.id && 'bg-sidebar-accent',
          )}
        >
          {page.icon}
          {page.label}
        </button>
      ))}
    </div>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mb-3">
      <div className="flex h-7 items-center px-2 text-[11.5px] font-medium text-muted-foreground">{title}</div>
      <div className="flex flex-col gap-px">{children}</div>
    </div>
  )
}

function ProjectGroup({ project, workspaces, selected }: { project: Project; workspaces: Workspace[]; selected?: string }) {
  const [open, setOpen] = useState(true)
  return (
    <div className="mb-1">
      <div className="group flex h-7 items-center rounded-md pr-1 hover:bg-sidebar-accent/60">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="flex h-full min-w-0 flex-1 items-center gap-1 px-1.5 text-[13px] font-medium"
          title={project.rootPath}
        >
          <ChevronRight className={cn('size-3.5 text-muted-foreground transition-transform', open && 'rotate-90')} />
          <span className="truncate">{project.name}</span>
        </button>
        <ProjectMenu project={project} />
        <Button variant="ghost"
          size="icon-xs"
          className="text-muted-foreground opacity-0 group-hover:opacity-100"
          title={`New workspace in ${project.name}`}
          onClick={() => showNewWorkspace(project.id)}
        >
          <Plus className="size-3.5" />
        </Button>
      </div>
      {open && (
        <div className="flex flex-col gap-px">
          {workspaces.map((w) => (
            <WorkspaceRow key={w.id} workspace={w} selected={w.id === selected} />
          ))}
        </div>
      )}
    </div>
  )
}

function WorkspaceRow({ workspace: w, selected, showProject }: { workspace: Workspace; selected: boolean; showProject?: boolean }) {
  const [renaming, setRenaming] = useState(false)
  const title = workspaceTitle(w)
  return (
    <div
      className={cn(
        'group relative flex h-8 items-center gap-2 rounded-md pr-1 pl-6 text-[13px]',
        selected ? 'bg-sidebar-accent text-foreground' : 'text-foreground/85 hover:bg-sidebar-accent/60',
      )}
    >
      <StatusDot status={w.status} className="absolute left-2.5" />
      <button type="button" onClick={() => openWorkspace(w.id)} className="flex h-full min-w-0 flex-1 items-center gap-2 text-left">
        <span className="min-w-0 flex-1 truncate">
          {showProject && <span className="text-muted-foreground">{w.projectName} · </span>}
          {title}
        </span>
        {w.kind === 'worktree' && <GitBranch className="size-3 shrink-0 text-muted-foreground/70" />}
        {(w.additions > 0 || w.deletions > 0) && (
          <span className="shrink-0 font-mono text-[11px] tabular-nums group-hover:hidden">
            <span className="text-success">+{w.additions}</span> <span className="text-destructive">−{w.deletions}</span>
          </span>
        )}
        {w.additions === 0 && w.deletions === 0 && (
          <span className="shrink-0 text-[11px] text-muted-foreground group-hover:hidden">{ago(w.activityAt)}</span>
        )}
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-xs" className="hidden text-muted-foreground group-hover:inline-flex data-[state=open]:inline-flex">
            <MoreHorizontal className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem
            onSelect={() => pinWorkspace(w.id, !w.pinned)}
          >
            {w.pinned ? <PinOff /> : <Pin />}
            {w.pinned ? 'Unpin' : 'Pin'}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setRenaming(true)}>
            <Pencil />
            Rename
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => archiveWorkspace(w.id)}>
            <Archive />
            Archive
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <PromptDialog
        open={renaming}
        onOpenChange={setRenaming}
        title="Rename workspace"
        initial={title}
        onSubmit={(value) => renameWorkspace(w.id, value)}
      />
    </div>
  )
}

function ConnectionFooter() {
  const conn = useApp((s) => s.conn)
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-t border-sidebar-border px-3 text-[11.5px] text-muted-foreground">
      <span
        className={cn(
          'size-1.5 rounded-full',
          conn.status === 'open' ? 'bg-success' : conn.status === 'connecting' ? 'bg-warning pulse-dot' : 'bg-destructive',
        )}
      />
      <span className="min-w-0 truncate">
        {conn.status === 'open'
          ? `${conn.hostname}${conn.version ? ` · service ${conn.version}` : ''}`
          : conn.status === 'connecting'
            ? 'Connecting…'
            : 'Disconnected'}
      </span>
      <Button variant="ghost" size="icon-xs" className="ml-auto text-muted-foreground" title="Settings (⌘,)" onClick={() => showPage('settings')}>
        <Settings className="size-3.5" />
      </Button>
    </div>
  )
}
