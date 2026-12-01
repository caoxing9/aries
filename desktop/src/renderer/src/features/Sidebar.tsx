// The sidebar, as the NSH app's (`ui/desktop/sidebar.rs`,
// `ui/shared/projects.rs`): the host line and its menu, New workspace,
// Search and Automations, then the pinned and the projects with their
// workspaces and conversations, and a row of icons at the foot.

import {
  Activity,
  ArrowDownUp,
  Bot,
  FolderInput,
  FolderMinus,
  List,
  PanelLeft,
  SlidersHorizontal,
  Archive,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronsUpDown,
  CircleArrowUp,
  CircleDot,
  Cpu,
  Ellipsis,
  Folder,
  FolderPlus,
  GitPullRequest,
  History,
  Layers,
  Link2,
  MessageSquare,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RotateCw,
  Search,
  Server,
  Settings,
  Settings2,
  SquarePen,
  Trash2,
  Workflow,
} from 'lucide-react'
import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import { restrictToParentElement, restrictToVerticalAxis } from '@dnd-kit/modifiers'
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { PromptDialog } from '@/components/ui/prompt-dialog'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { t, tf } from '@/i18n'
import type { Agent, Project, Workspace } from '@/lib/model'
import { useRegistry } from '@/lib/registry'
import {
  CONVERSATIONS_SHOWN,
  conversationTitle,
  type ConversationGroup,
  conversationGroups,
  type Group,
  groups as groupsOf,
  type Organize,
  organizedEntries,
  pinnedConversations,
  projectLists,
  sectionGroups,
  type SidebarMode,
  rowStatus,
  type RowStatus,
  type SidebarEntry,
  workspaceEntry,
  workspaceShownAgent,
  workspaceStatus,
  workspaceTitle,
} from '@/lib/sidebar'
import { cn } from '@/lib/utils'
import {
  archiveAgent,
  client,
  markUnread,
  newChatIn,
  onNewChat,
  openAgent,
  openWorkspace,
  pinAgent,
  pinWorkspace,
  setAgentSection,
  recoverWorkspace,
  showNewWorkspace,
  showPage,
  useApp,
} from '@/store/app'
import { addSection, expand, moveProject, removeSection, renameSection, setOrganize, toggleCollapsed, useLayout } from '@/store/layout'
import { useSettings } from '@/store/settings'
import { useShell } from '@/store/shell'
import { useHosts } from './hosts/store'
import { removeProject } from './pages/Projects'
import { openPalette, openProjectSettings } from './pages/store'
import { labelTone, openFrameDialog } from './shell/dialogs'
import { openReportIssue } from './shell/Feedback'
import { openUpdate } from './pages/dialogStore'
import { StatusMark } from './shell/StatusMark'

/** The pages the foot's "…" leads to, by the ids a page may be registered under. */
const PULL_REQUESTS = ['inbox', 'pull-requests']
const INTEGRATIONS = ['integrations']
const PLUGINS = ['extensions', 'plugins']

function usePageId(ids: string[]): string | undefined {
  const pages = useRegistry((s) => s.pages)
  return ids.find((id) => pages.some((p) => p.id === id))
}

// ---------------------------------------------------------------------------
// The lists

function useLists() {
  const projects = useApp((s) => s.projects)
  const workspaces = useApp((s) => s.workspaces)
  const agents = useApp((s) => s.agents)
  const open = useApp((s) => (s.view.kind === 'workspace' ? s.view.workspaceId : undefined))
  const order = useLayout((l) => l.projectOrder)
  return useMemo(() => ({ projects, workspaces, agents, order, open }), [projects, workspaces, agents, order, open])
}

/** The sidebar's rows that ⌘1–⌘9 open, as it lists them now. */
export function currentSidebarEntries(): SidebarEntry[] {
  const { projects, workspaces, agents, view, providers } = useApp.getState()
  const { projectOrder, collapsed, organize } = useLayout.getState()
  return organizedEntries(
    { projects, workspaces, agents, order: projectOrder, open: view.kind === 'workspace' ? view.workspaceId : undefined },
    collapsed,
    organize,
    (id) => providers.find((p) => p.id === id)?.label ?? id,
  )
}

/** ⌘`n`: the sidebar's `n`th row (1 is the first). */
export function openSidebarEntry(n: number): void {
  const entry = currentSidebarEntries()[n - 1]
  if (!entry) return
  if (entry.kind === 'conversation') openAgent(entry.agentId)
  else openWorkspace(entry.workspaceId)
}

/** Whether ⌘ is held: the rows show their ⌘1–9. */
function useCommandHeld(): boolean {
  const [held, setHeld] = useState(false)
  useEffect(() => {
    const on = (e: KeyboardEvent) => setHeld(e.metaKey && !e.ctrlKey && !e.altKey)
    const off = () => setHeld(false)
    window.addEventListener('keydown', on)
    window.addEventListener('keyup', on)
    window.addEventListener('blur', off)
    return () => {
      window.removeEventListener('keydown', on)
      window.removeEventListener('keyup', on)
      window.removeEventListener('blur', off)
    }
  }, [])
  return held
}

// ---------------------------------------------------------------------------

export function Sidebar() {
  const view = useApp((s) => s.view)
  return (
    <aside className="flex h-full w-full flex-col text-sidebar-foreground" data-testid="sidebar">
      {/* Where the title bar was: it drags the window; the traffic lights and the toggle sit on it. */}
      <div className="drag h-10 shrink-0" />
      <HostLine />
      <div className="px-2 pb-2">
        <NavItem
          icon={<Plus />}
          label={t('New')}
          active={view.kind === 'new' && !view.scoped}
          onClick={() => showNewWorkspace()}
        />
        <NavItem icon={<Search />} label={t('Search')} onClick={() => openPalette(true)} hint="⌘K" />
        <NavItem
          icon={<CalendarClock />}
          label={t('Automations')}
          active={view.kind === 'page' && view.page === 'schedules'}
          onClick={() => showPage('schedules')}
        />
      </div>
      <ProjectList />
      <Footer />
    </aside>
  )
}

function NavItem({ icon, label, active, onClick, hint }: { icon: ReactNode; label: string; active?: boolean; onClick: () => void; hint?: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className={cn(
        'my-px flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[14px] text-foreground transition-colors hover:bg-sidebar-accent/60 active:opacity-70 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground',
        active && 'bg-sidebar-accent hover:bg-sidebar-accent',
      )}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint && <span className="mr-0.5 text-[11px] text-muted-foreground/70">{hint}</span>}
    </button>
  )
}

/** A row's small button (`kit::row_btn`): 24 pt, its icon 14. */
function RowButton({ icon, label, onClick, className }: { icon: ReactNode; label: string; onClick: () => void; className?: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      className={cn(
        'flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/80 hover:bg-foreground/[0.07] hover:text-foreground [&>svg]:size-3.5',
        className,
      )}
    >
      {icon}
    </button>
  )
}

/** A menu's row (`kit::menu_row`): its icon, its words and a line under them, a check when it is the one chosen. */
function MenuRow({
  icon,
  label,
  description,
  checked,
  danger,
  onSelect,
}: {
  icon?: ReactNode
  label: string
  description?: string
  checked?: boolean
  danger?: boolean
  onSelect: () => void
}) {
  return (
    <DropdownMenuItem variant={danger ? 'destructive' : 'default'} onSelect={onSelect} className="items-start">
      {icon && <span className="mt-0.5 flex [&>svg]:size-4">{icon}</span>}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{label}</span>
        {description && <span className="truncate text-[11.5px] text-muted-foreground">{description}</span>}
      </span>
      {checked && <Check className="mt-0.5 ml-2 size-4" />}
    </DropdownMenuItem>
  )
}

// ---------------------------------------------------------------------------
// The host line

/** The connection's mark: the loader while it is being reached, a dot once it answers or cannot be reached. */
function ConnMark() {
  const conn = useApp((s) => s.conn)
  return (
    <span className="flex size-4 shrink-0 items-center justify-center" data-conn={conn.status}>
      {conn.status === 'connecting' ? (
        <Spinner className="size-3.5 text-muted-foreground" />
      ) : (
        <span className={cn('size-[7px] rounded-full', conn.status === 'open' ? 'bg-[var(--dot-success)]' : 'bg-[var(--dot-danger)]')} />
      )}
    </span>
  )
}

function HostLine() {
  const conn = useApp((s) => s.conn)
  const hosts = useHosts((s) => s.state)
  const width = useLayout((l) => l.sidebarWidth)
  const all = hosts ? [...hosts.spaces, ...hosts.hosts] : []
  const current = hosts?.current ? all.find((h) => h.id === hosts.current) : undefined
  const otherSpaces = hosts?.spaces.filter((s) => s.id !== null) ?? []
  const mySpace = hosts?.spaces.find((s) => s.id === null)
  // Another computer's or space's name; this Mac's first space's once there are others beside it.
  const remote = current?.name ?? (otherSpaces.length && mySpace ? mySpace.name : undefined)
  const words =
    conn.status === 'connecting'
      ? remote
        ? tf('Connecting to {}…', remote)
        : t('Connecting…')
      : conn.status === 'open'
        ? (remote ?? (conn.hostname || t('This Mac')))
        : tf('{} offline', remote ?? t('This Mac'))
  return (
    <div className="px-2">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={words}
            data-testid="host-line"
            className="no-drag mb-1 flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left hover:bg-sidebar-accent/60"
          >
            <span className="flex min-w-0 flex-1 items-center gap-[5px]">
              <ConnMark />
              <span className="truncate text-[14px] font-medium">{words}</span>
            </span>
            <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground/70" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" style={{ width: width - 16 }}>
          <DropdownMenuLabel className="text-[12px] font-medium text-muted-foreground">
            {otherSpaces.length ? t('Spaces on this Mac') : t('Hosts')}
          </DropdownMenuLabel>
          <MenuRow
            icon={<Cpu />}
            label={mySpace && otherSpaces.length ? mySpace.name : t('This Mac')}
            checked={!hosts?.current}
            onSelect={() => void window.sophon.hosts?.switchTo(null)}
          />
          {otherSpaces.map((s) => (
            <MenuRow key={s.id} icon={<Folder />} label={s.name} checked={s.current} onSelect={() => void window.sophon.hosts.switchTo(s.id)} />
          ))}
          <MenuRow icon={<FolderPlus />} label={t('New space…')} onSelect={() => openFrameDialog({ kind: 'new-space' })} />
          {!!hosts?.hosts.length && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-[12px] font-medium text-muted-foreground">{t('Other computers')}</DropdownMenuLabel>
              {hosts.hosts.map((h) => (
                <MenuRow key={h.id} icon={<Server />} label={h.name} checked={h.current} onSelect={() => void window.sophon.hosts.switchTo(h.id)} />
              ))}
            </>
          )}
          <DropdownMenuSeparator />
          <MenuRow icon={<Plus />} label={t('Add host…')} onSelect={() => openFrameDialog({ kind: 'add-host' })} />
          <MenuRow icon={<Link2 />} label={t('Pair a device…')} onSelect={() => showPage('settings', { tab: 'connections', pair: String(Date.now()) })} />
          {current?.id && (
            <>
              <MenuRow
                icon={<Pencil />}
                label={t('Rename this host…')}
                onSelect={() => openFrameDialog({ kind: 'rename-host', id: current.id!, name: current.name })}
              />
              <MenuRow icon={<Trash2 />} danger label={t('Remove this host')} onSelect={() => void window.sophon.hosts.remove(current.id!)} />
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Projects

const MODE_TITLE: Record<SidebarMode, string> = { project: 'Projects', agent: 'Conversations by agent', list: 'Recents' }

/** The heading over the lists: what they are grouped by, the menu that organizes them, and Add project. */
function ProjectsHeading() {
  const organize = useLayout((l) => l.organize)
  const [naming, setNaming] = useState(false)
  return (
    <div className="mx-2 flex h-7 shrink-0 items-center gap-0.5 pr-0.5 pl-2">
      <span className="flex-1 text-[12px] font-medium text-muted-foreground">{t(MODE_TITLE[organize.mode])}</span>
      <OrganizeMenu organize={organize} onNewSection={() => setNaming(true)} />
      {/* As Claude's: the new conversation page, where a project is picked or a folder added. */}
      {organize.mode === 'project' && <RowButton icon={<Plus />} label={t('New conversation')} onClick={() => showNewWorkspace()} />}
      <PromptDialog
        open={naming}
        onOpenChange={setNaming}
        title={t('New section')}
        initial=""
        confirm={t('Create')}
        onSubmit={(name) => addSection(name)}
      />
    </div>
  )
}

/** As Claude's: how the sidebar groups and orders conversations, whose it shows, and a new section. */
function OrganizeMenu({ organize, onNewSection }: { organize: Organize; onNewSection: () => void }) {
  const providers = useApp((s) => s.providers)
  const agents = useApp((s) => s.agents)
  const used = useMemo(() => new Set(Object.values(agents).map((a) => a.provider)), [agents])
  const choices = providers.filter((p) => used.has(p.id))
  const pick = (label: string, checked: boolean, onSelect: () => void, icon?: ReactNode) => (
    <MenuRow key={label} icon={icon} label={label} checked={checked} onSelect={onSelect} />
  )
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('Organize sidebar')}
          title={t('Organize sidebar')}
          className="flex size-6 items-center justify-center rounded-md text-muted-foreground/80 hover:bg-foreground/[0.07] hover:text-foreground data-[state=open]:bg-foreground/[0.07]"
        >
          <SlidersHorizontal className="size-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52">
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2 text-[13px]">
            <PanelLeft className="size-4 text-muted-foreground" />
            {t('Organize sidebar')}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-44">
            {pick(t('By project'), organize.mode === 'project', () => setOrganize({ mode: 'project' }), <Folder />)}
            {pick(t('By agent'), organize.mode === 'agent', () => setOrganize({ mode: 'agent' }), <Bot />)}
            {pick(t('In one list'), organize.mode === 'list', () => setOrganize({ mode: 'list' }), <List />)}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2 text-[13px]">
            <ArrowDownUp className="size-4 text-muted-foreground" />
            {t('Sort by')}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-44">
            {pick(t('Last updated'), organize.sort === 'updated', () => setOrganize({ sort: 'updated' }))}
            {pick(t('Date created'), organize.sort === 'created', () => setOrganize({ sort: 'created' }))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2 text-[13px]">
            <MessageSquare className="size-4 text-muted-foreground" />
            {t('Agent type')}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-44">
            {pick(t('All agents'), organize.agent === 'all', () => setOrganize({ agent: 'all' }))}
            {choices.map((p) => pick(p.label, organize.agent === p.id, () => setOrganize({ agent: p.id })))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <MenuRow icon={<Plus />} label={t('New section')} onSelect={onNewSection} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

type Badges = Map<string, number>

function ProjectList() {
  const all = useLists()
  const collapsed = useLayout((l) => l.collapsed)
  const organize = useLayout((l) => l.organize)
  const providers = useApp((s) => s.providers)
  const label = useMemo(() => (id: string) => providers.find((p) => p.id === id)?.label ?? id, [providers])
  // By project, what a section or the agent filter takes away is not in its project.
  const lists = useMemo(() => projectLists(all, organize), [all, organize])
  const groups = useMemo(() => groupsOf(lists), [lists])
  const sections = useMemo(() => sectionGroups(all, organize), [all, organize])
  const rest = useMemo(() => (organize.mode === 'project' ? [] : conversationGroups(all, organize, label)), [all, organize, label])
  const held = useCommandHeld()
  const numbers = useSettings((s) => s.numberShortcuts)
  const badges = useMemo(() => {
    const map: Badges = new Map()
    if (!held || !numbers) return map
    organizedEntries(all, collapsed, organize, label)
      .slice(0, 9)
      .forEach((e, i) => map.set(e.kind === 'conversation' ? `a:${e.agentId}` : `w:${e.workspaceId}`, i + 1))
    return map
  }, [held, numbers, all, collapsed, organize, label])

  // A project's new conversation unfolds it.
  useEffect(() => onNewChat((projectId) => expand(projectId)), [])

  const nothing = organize.mode === 'project' ? groups.length === 0 : rest.every((g) => g.agents.length === 0) && pinnedConversations(all, organize).length === 0
  if (nothing && sections.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <ProjectsHeading />
        <ServiceStatus />
      </div>
    )
  }
  const pinned = groups.find((g) => !g.project)
  const projects = groups.filter((g) => g.project)
  const order = projects.map((p) => p.project!.id)
  const pinnedByConversation = organize.mode === 'project' ? [] : pinnedConversations(all, organize)
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto pb-2" data-testid="project-list" data-organize={organize.mode}>
      {organize.mode === 'project' && pinned && <PinnedGroup group={pinned} folded={collapsed.includes('pinned')} badges={badges} agents={lists.agents} />}
      {organize.mode !== 'project' && pinnedByConversation.length > 0 && (
        <ConversationSection group={{ key: 'pinned', title: 'Pinned', agents: pinnedByConversation }} folded={collapsed.includes('pinned')} badges={badges} />
      )}
      {sections.map((g) => (
        <ConversationSection key={g.key} group={g} folded={collapsed.includes(g.key)} badges={badges} />
      ))}
      <ProjectsHeading />
      {organize.mode === 'project'
        ? (
            <SortableProjects order={order}>
              {projects.map((g) => (
                <ProjectGroup key={g.project!.id} group={g} folded={collapsed.includes(g.project!.id)} badges={badges} agents={lists.agents} />
              ))}
            </SortableProjects>
          )
        : rest.map((g) =>
            organize.mode === 'list' ? (
              <div key={g.key} data-testid="conversation-list">
                {g.agents.map((a) => (
                  <ConversationRow key={a.id} agent={a} badge={badges.get(`a:${a.id}`)} />
                ))}
              </div>
            ) : (
              <ConversationSection key={g.key} group={g} folded={collapsed.includes(g.key)} badges={badges} />
            ),
          )}
    </div>
  )
}

/** A folding group of conversation rows: Pinned (by agent or in one list), a section, an agent. Its own menu when it is a section. */
function ConversationSection({ group, folded, badges }: { group: ConversationGroup; folded: boolean; badges: Badges }) {
  const [renaming, setRenaming] = useState(false)
  return (
    <div className="mb-3" data-testid="sidebar-section" data-section={group.section}>
      <div className="group mx-2 flex h-7 items-center rounded-lg pr-0.5 hover:bg-sidebar-accent/60">
        <button
          type="button"
          aria-label={t(group.title)}
          aria-expanded={!folded}
          onClick={() => toggleCollapsed(group.key)}
          className="flex h-7 min-w-0 flex-1 items-center gap-1 px-2"
        >
          <ChevronDown className={cn('size-[13px] shrink-0 text-muted-foreground/70 transition-transform', folded && '-rotate-90')} />
          <span className="truncate text-[12px] font-medium text-muted-foreground">{group.section ? group.title : t(group.title)}</span>
          {group.section && group.agents.length > 0 && <span className="text-[11px] text-muted-foreground/60">{group.agents.length}</span>}
        </button>
        {group.section && (
          <div data-row-actions className="flex items-center opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 has-[[data-state=open]]:opacity-100">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t('Section actions')}
                  className="flex size-6 items-center justify-center rounded-md text-muted-foreground/80 hover:bg-foreground/[0.07]"
                >
                  <Ellipsis className="size-3.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <MenuRow icon={<Pencil />} label={t('Rename')} onSelect={() => setRenaming(true)} />
                <MenuRow
                  icon={<Trash2 />}
                  danger
                  label={t('Delete section')}
                  description={t('Its conversations go back to where they were')}
                  onSelect={() => {
                    for (const a of group.agents) setAgentSection(a.id, undefined)
                    removeSection(group.section!)
                  }}
                />
              </DropdownMenuContent>
            </DropdownMenu>
            <PromptDialog
              open={renaming}
              onOpenChange={setRenaming}
              title={t('Rename section')}
              initial={group.title}
              onSubmit={(name) => {
                if (name === group.section) return
                renameSection(group.section!, name)
                for (const a of group.agents) setAgentSection(a.id, name)
              }}
            />
          </div>
        )}
      </div>
      {!folded && (
        <div>
          {group.agents.map((a) => (
            <ConversationRow key={a.id} agent={a} badge={badges.get(`a:${a.id}`)} />
          ))}
          {group.section && group.agents.length === 0 && (
            <p className="mx-2 px-6 py-1 text-[12px] text-muted-foreground/70">{t('Move a conversation here from its … menu')}</p>
          )}
        </div>
      )}
    </div>
  )
}

function PinnedGroup({ group, folded, badges, agents }: { group: Group; folded: boolean; badges: Badges; agents: Record<string, Agent> }) {
  return (
    <div className="mb-3">
      <button
        type="button"
        aria-label={t('Pinned')}
        onClick={() => toggleCollapsed('pinned')}
        className="flex h-7 w-full items-center gap-1 px-4 hover:bg-sidebar-accent/60"
      >
        <ChevronDown className={cn('size-[13px] text-muted-foreground/70 transition-transform', folded && '-rotate-90')} />
        <span className="text-[12px] font-medium text-muted-foreground">{t('Pinned')}</span>
      </button>
      {!folded && (
        <div>
          {group.conversations.map((a) => (
            <ConversationRow key={a.id} agent={a} badge={badges.get(`a:${a.id}`)} />
          ))}
          {group.workspaces.map((w) => (
            <WorkspaceEntry key={w.id} workspace={w} badges={badges} agents={agents} />
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * The projects, in the order dragged: dnd-kit's sortable list. A drag
 * starts once the pointer has gone 5px (a press alone folds the project);
 * Space or Enter on a focused header picks it up for the arrow keys.
 */
function SortableProjects({ order, children }: { order: string[]; children: ReactNode }) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return
    moveProject(order, String(active.id), order.indexOf(String(over.id)))
  }
  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={[restrictToVerticalAxis, restrictToParentElement]} onDragEnd={onDragEnd}>
      <SortableContext items={order} strategy={verticalListSortingStrategy}>
        <div>{children}</div>
      </SortableContext>
    </DndContext>
  )
}

function ProjectGroup({ group, folded, badges, agents }: { group: Group; folded: boolean; badges: Badges; agents: Record<string, Agent> }) {
  const project = group.project!
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: project.id })

  return (
    <div
      data-project={project.id}
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition, position: 'relative', zIndex: isDragging ? 10 : undefined }}
    >
      <div
        data-project-row={project.id}
        className={cn(
          'group mx-2 my-0.5 flex h-8 cursor-default items-center gap-2 rounded-lg pr-0.5 pl-1 transition-colors select-none hover:bg-sidebar-accent/60',
          isDragging && 'bg-sidebar-accent shadow-sm',
        )}
      >
        <div
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          role="button"
          aria-label={project.name}
          aria-expanded={!folded}
          aria-roledescription={t('Project, can be dragged into another place')}
          onClick={() => toggleCollapsed(project.id)}
          className="flex h-8 min-w-0 flex-1 items-center gap-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/40 rounded-md"
          title={project.rootPath}
        >
          <ChevronDown className={cn('size-[13px] shrink-0 text-muted-foreground/70 transition-transform', folded && '-rotate-90')} />
          <Folder className="size-[15px] shrink-0 text-muted-foreground/70" />
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-muted-foreground group-hover:text-foreground">
            {project.name}
          </span>
        </div>
        <div
          data-row-actions
          className="flex items-center opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 has-[[data-state=open]]:opacity-100"
        >
          <RowButton icon={<Plus />} label={t('New workspace in project')} onClick={() => project.rootPath && newChatIn(project.id)} />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t('Project actions')}
                className="flex size-6 items-center justify-center rounded-md text-muted-foreground/80 hover:bg-foreground/[0.07]"
              >
                <Ellipsis className="size-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <MenuRow icon={<Settings2 />} label={t('Project settings')} onSelect={() => openProjectSettings(project)} />
              <MenuRow
                icon={<Pencil />}
                label={t('Rename')}
                onSelect={() => openFrameDialog({ kind: 'rename-project', id: project.id, name: project.name })}
              />
              <DropdownMenuSeparator />
              <MenuRow icon={<Trash2 />} danger label={t('Remove from Sophon')} onSelect={() => removeProject(project.id)} />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {!folded && (
        <div className="ml-[18px]">
          <DraftRow project={project} />
          {group.workspaces.map((w) => (
            <WorkspaceEntry key={w.id} workspace={w} badges={badges} agents={agents} />
          ))}
        </div>
      )}
    </div>
  )
}

/** The new conversation being written in a project (its + or ⌘T), first in its list until its first message makes it. */
function DraftRow({ project }: { project: Project }) {
  const here = useApp((s) => s.view.kind === 'new' && !!s.view.scoped && s.view.projectId === project.id)
  if (!here) return null
  return (
    <div className="mx-2 mb-0.5 flex h-8 items-center gap-2 rounded-lg bg-sidebar-accent pr-[12.5px] pl-2" data-testid="draft-row">
      <span className="min-w-0 flex-1 truncate text-[14px]">{t('New conversation')}</span>
      <span className="flex w-[15px] items-center">
        <SquarePen className="size-[13px] text-muted-foreground" />
      </span>
    </div>
  )
}

/** A workspace: its conversations each a row when it has several, else its own row; nothing for a project's bare folder. */
function WorkspaceEntry({ workspace, badges, agents }: { workspace: Workspace; badges: Badges; agents: Record<string, Agent> }) {
  const open = useApp((s) => (s.view.kind === 'workspace' ? s.view.workspaceId : undefined))
  const [limit, setLimit] = useState(CONVERSATIONS_SHOWN)
  const entry = workspaceEntry(workspace, agents, open)
  if (entry.kind === 'none') return null
  if (entry.kind === 'workspace') return <WorkspaceRow workspace={workspace} badge={badges.get(`w:${workspace.id}`)} />
  const more = entry.agents.length - limit
  return (
    <div>
      {entry.agents.slice(0, limit).map((a) => (
        <ConversationRow key={a.id} agent={a} badge={badges.get(`a:${a.id}`)} />
      ))}
      {more > 0 && (
        <button
          type="button"
          onClick={() => setLimit((l) => l + 20)}
          className="mx-2 flex h-7 w-[calc(100%-1rem)] items-center rounded-lg pl-[31px] text-[12px] text-muted-foreground hover:bg-sidebar-accent/60"
        >
          {tf('Show {} more', more)}
        </button>
      )}
    </div>
  )
}

/** A row's ⌘1–9 while ⌘ is held. */
function NumberBadge({ n }: { n?: number }) {
  if (!n) return null
  return (
    <span className="mr-1 flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded bg-foreground/[0.08] px-[5px] text-[11px] font-medium text-muted-foreground">
      ⌘{n}
    </span>
  )
}

/**
 * The frame of a row (a conversation's, a workspace's): its fill when chosen,
 * the pointer's over it; its actions under the pointer and while its menu is
 * open, its mark at its end otherwise (none while ⌘ shows its number).
 */
function Row({
  selected,
  onOpen,
  title,
  status,
  badge,
  extra,
  actions,
  menu,
  testId,
}: {
  selected: boolean
  onOpen: () => void
  title: string
  status: RowStatus
  badge?: number
  extra?: ReactNode
  actions: ReactNode
  menu: ReactNode
  testId: string
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  return (
    <div
      className={cn('mx-2 mb-0.5 rounded-lg transition-colors', selected && 'bg-sidebar-accent')}
      data-testid={testId}
      data-status={status}
      data-selected={selected || undefined}
    >
      <div className="group flex items-center rounded-lg pr-1 transition-colors hover:bg-sidebar-accent/60">
        <button type="button" onClick={onOpen} className="flex h-8 min-w-0 flex-1 items-center gap-2 pl-2 text-left">
          <span className="min-w-0 flex-1 truncate text-[14px] text-foreground">{title}</span>
          {extra}
          <NumberBadge n={badge} />
        </button>
        {!badge && (
          <div
            className={cn(
              'flex shrink-0 items-center overflow-hidden transition-opacity',
              // Under the pointer, and while the keyboard is on the row (its actions are reached by Tab).
              menuOpen
                ? 'max-w-[200px] opacity-100'
                : 'max-w-0 opacity-0 group-focus-within:max-w-[200px] group-focus-within:opacity-100 group-hover:max-w-[200px] group-hover:opacity-100',
            )}
          >
            {actions}
            <DropdownMenu onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t('More')}
                  className="flex size-6 items-center justify-center rounded-md text-muted-foreground/80 hover:bg-foreground/[0.07]"
                >
                  <Ellipsis className="size-3.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">{menu}</DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
        {!badge && status !== 'idle' && (
          <span
            className={cn(
              'pointer-events-none flex shrink-0 items-center overflow-hidden transition-opacity group-focus-within:max-w-0 group-focus-within:opacity-0 group-hover:max-w-0 group-hover:opacity-0',
              menuOpen ? 'max-w-0 opacity-0' : 'max-w-[19.5px]',
            )}
          >
            <StatusMark status={status} className="mr-[4.5px]" />
          </span>
        )}
      </div>
    </div>
  )
}

function PinActions({ pinned, onPin, onArchive }: { pinned: boolean; onPin: (pinned: boolean) => void; onArchive: () => void }) {
  return (
    <>
      <RowButton icon={pinned ? <PinOff /> : <Pin />} label={pinned ? t('Unpin') : t('Pin')} onClick={() => onPin(!pinned)} />
      <RowButton icon={<Archive />} label={t('Archive')} onClick={onArchive} />
    </>
  )
}

function ConversationRow({ agent, badge }: { agent: Agent; badge?: number }) {
  const selected = useApp((s) => s.view.kind === 'workspace' && s.view.agentId === agent.id && s.drafting !== s.view.workspaceId)
  const title = conversationTitle(agent)
  return (
    <Row
      testId="conversation-row"
      selected={selected}
      onOpen={() => openAgent(agent.id)}
      title={title}
      status={rowStatus(agent)}
      badge={badge}
      actions={<PinActions pinned={agent.pinned} onPin={(p) => pinAgent(agent.id, p)} onArchive={() => archiveAgent(agent.id)} />}
      menu={
        <>
          <MenuRow icon={<Pencil />} label={t('Rename')} onSelect={() => openFrameDialog({ kind: 'rename-agent', id: agent.id, name: title })} />
          <MenuRow
            icon={agent.pinned ? <PinOff /> : <Pin />}
            label={agent.pinned ? t('Unpin') : t('Pin')}
            onSelect={() => pinAgent(agent.id, !agent.pinned)}
          />
          <SectionMenu agent={agent} />
          <MenuRow icon={<Archive />} label={t('Archive')} onSelect={() => archiveAgent(agent.id)} />
        </>
      }
    />
  )
}

/** "Move to section": the user's sections, a new one, or out of the one it is in. */
function SectionMenu({ agent }: { agent: Agent }) {
  const sections = useLayout((l) => l.organize.sections)
  const [naming, setNaming] = useState(false)
  const names = agent.section && !sections.includes(agent.section) ? [...sections, agent.section] : sections
  return (
    <>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className="gap-2 text-[13px]">
          <FolderInput className="size-4 text-muted-foreground" />
          {t('Move to section')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-44">
          {names.map((name) => (
            <MenuRow key={name} label={name} checked={agent.section === name} onSelect={() => setAgentSection(agent.id, name)} />
          ))}
          {names.length > 0 && <DropdownMenuSeparator />}
          <MenuRow icon={<Plus />} label={t('New section…')} onSelect={() => setNaming(true)} />
          {agent.section && <MenuRow icon={<FolderMinus />} label={t('Remove from section')} onSelect={() => setAgentSection(agent.id, undefined)} />}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <PromptDialog
        open={naming}
        onOpenChange={setNaming}
        title={t('New section')}
        initial=""
        confirm={t('Create')}
        onSubmit={(name) => {
          addSection(name)
          setAgentSection(agent.id, name)
        }}
      />
    </>
  )
}

function WorkspaceRow({ workspace: w, badge }: { workspace: Workspace; badge?: number }) {
  const agents = useApp((s) => s.agents)
  const colors = useApp((s) => s.labelColors)
  const selected = useApp((s) => s.view.kind === 'workspace' && s.view.workspaceId === w.id)
  const title = workspaceTitle(w, agents)
  const archive = () => openFrameDialog({ kind: 'archive-workspace', id: w.id, name: w.name || title })
  return (
    <Row
      testId="workspace-row"
      selected={selected}
      onOpen={() => openWorkspace(w.id)}
      title={title}
      status={workspaceStatus(w, agents)}
      badge={badge}
      extra={
        !!w.labels?.length && (
          <span className="flex gap-[3px]">
            {w.labels.map((l) => (
              <span key={l} title={l} className="size-1.5 rounded-full" style={{ background: labelTone(colors[l] ?? 'violet') }} />
            ))}
          </span>
        )
      }
      actions={<PinActions pinned={w.pinned} onPin={(p) => pinWorkspace(w.id, p)} onArchive={archive} />}
      menu={
        <>
          <MenuRow icon={w.pinned ? <PinOff /> : <Pin />} label={w.pinned ? t('Unpin') : t('Pin')} onSelect={() => pinWorkspace(w.id, !w.pinned)} />
          <MenuRow icon={<CircleDot />} label={t('Mark as unread')} onSelect={() => markUnread(w.id)} />
          <MenuRow icon={<Layers />} label={t('Labels…')} onSelect={() => openFrameDialog({ kind: 'labels', workspaceId: w.id })} />
          <MenuRow
            icon={<RotateCw />}
            label={t('Recover files')}
            description={t('If its folder went missing')}
            onSelect={() => recoverWorkspace(w.id)}
          />
          <MenuRow
            icon={<Pencil />}
            label={t('Rename')}
            onSelect={() => {
              // The row shows its newest conversation, by that one's title: a rename names it.
              const shown = workspaceShownAgent(w, agents)
              if (shown) openFrameDialog({ kind: 'rename-agent', id: shown.id, name: conversationTitle(shown) })
              else openFrameDialog({ kind: 'rename-workspace', id: w.id, name: w.name })
            }}
          />
          <DropdownMenuSeparator />
          <MenuRow icon={<Archive />} danger label={t('Archive workspace')} onSelect={archive} />
        </>
      }
    />
  )
}

/** With no projects: what the service is doing, and a way to start it again when it would not start. */
function ServiceStatus() {
  const conn = useApp((s) => s.conn)
  const remote = useHosts((s) => !!s.state?.current)
  const failed = conn.status === 'closed' && !!conn.error
  const words =
    conn.status === 'open'
      ? t('No projects yet')
      : remote
        ? ''
        : failed
          ? tf('The service on this Mac did not start: {}', conn.error)
          : t('Starting the service…')
  return (
    <div className="flex flex-1 flex-col items-start gap-3 px-4 pt-4" data-testid="service-status">
      {words && <p className="text-[12px] leading-[18px] text-muted-foreground">{words}</p>}
      {failed && !remote && (
        <Button variant="secondary" size="sm" onClick={() => client.reconnect()}>
          <RotateCw />
          {t('Try again')}
        </Button>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// The foot

function FootButton({ icon, label, tip, on, onClick }: { icon: ReactNode; label: string; tip: string; on?: boolean; onClick: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          onClick={onClick}
          className={cn(
            'flex size-[30px] items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-accent/60 active:opacity-70 [&>svg]:size-4',
            on && 'bg-sidebar-accent text-foreground hover:bg-sidebar-accent',
          )}
        >
          {icon}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">{tip}</TooltipContent>
    </Tooltip>
  )
}

function Footer() {
  const page = useApp((s) => (s.view.kind === 'page' ? s.view.page : undefined))
  const pulls = usePageId(PULL_REQUESTS)
  const integrations = usePageId(INTEGRATIONS)
  const plugins = usePageId(PLUGINS)
  const elsewhere = !!page && [pulls, integrations, plugins].includes(page)
  // Integrations are the plugins page's other kind until they have a page of their own.
  const openIntegrations = integrations
    ? () => showPage(integrations)
    : plugins === 'plugins'
      ? () => showPage('plugins', { kind: 'integration' })
      : undefined
  return (
    <div className="mx-2 flex shrink-0 items-center gap-0.5 border-t border-sidebar-border/60 px-1 py-2" data-testid="sidebar-footer">
      <FootButton icon={<Settings />} label={t('Settings')} tip={t('Settings  ⌘,')} on={page === 'settings'} onClick={() => showPage('settings')} />
      <FootButton icon={<Activity />} label={t('Usage')} tip={t('Usage')} on={page === 'usage'} onClick={() => showPage('usage')} />
      <FootButton icon={<History />} label={t('History')} tip={t('History')} on={page === 'history'} onClick={() => showPage('history')} />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={t('More')}
            className={cn(
              'flex size-[30px] items-center justify-center rounded-lg text-muted-foreground hover:bg-sidebar-accent/60 data-[state=open]:bg-sidebar-accent',
              elsewhere && 'bg-sidebar-accent',
            )}
          >
            <Ellipsis className="size-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start">
          {pulls && <MenuRow icon={<GitPullRequest />} label={t('Pull requests')} onSelect={() => showPage(pulls)} />}
          {pulls && <DropdownMenuSeparator />}
          {openIntegrations && <MenuRow icon={<Workflow />} label={t('Integrations')} onSelect={openIntegrations} />}
          {plugins && <MenuRow icon={<Layers />} label={t('Plugins')} onSelect={() => showPage(plugins)} />}
          {(openIntegrations || plugins) && <DropdownMenuSeparator />}
          <MenuRow icon={<MessageSquare />} label={t('Feedback')} onSelect={openReportIssue} />
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="flex-1" />
      <UpdateButton />
    </div>
  )
}

/**
 * The way to a newer version, at the foot's right end: a round arrow in the
 * accent with a dot, its words under the pointer ("Update to 0.2.45",
 * "Downloading 40%"); there only while there is one.
 */
function UpdateButton() {
  const update = useShell((s) => s.update)
  if (update.status !== 'ready' && update.status !== 'downloading') return null
  const busy = update.status === 'downloading'
  const words = busy ? tf('Downloading {}%', Math.round(update.percent)) : tf('Update to {}', update.version)
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={t('Update the app')}
          data-testid="update-button"
          title={words}
          onClick={() => !busy && openUpdate()}
          className="relative flex size-[30px] items-center justify-center rounded-lg hover:bg-sidebar-accent/60 active:opacity-70"
        >
          <CircleArrowUp className={cn('size-4', busy ? 'text-muted-foreground' : 'text-primary')} />
          {!busy && <span className="absolute top-[5px] right-[5px] size-1.5 rounded-full bg-[var(--dot-danger)]" />}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">{words}</TooltipContent>
    </Tooltip>
  )
}
