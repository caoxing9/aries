import {
  Activity,
  AppWindow,
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  FolderInput,
  Users,
  Bell,
  BellOff,
  Bot,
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
  FolderOpen,
  FolderPlus,
  GitFork,
  GitPullRequest,
  Layers,
  Link2,
  ListTodo,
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
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import {
  createContext,
  type CSSProperties,
  type DragEvent,
  memo,
  type MouseEvent,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Button } from '@/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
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
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { isZh, t, tf } from '@/i18n'
import { chatTime } from '@aries/core/text'
import { type Subagent } from '@aries/core/conversation'
import { type Agent, folderName, type Project, supervisedWorkersOf, type Workspace } from '@aries/core/model'
import { type ChildRef, selectSidebarTreeChildren } from '@aries/core/subagents'
import { useRegistry } from '@/lib/registry'
import {
  CONVERSATIONS_SHOWN,
  conversationTitle,
  type ConversationGroup,
  conversationGroups,
  type Group,
  groupOf,
  groups as groupsOf,
  type UserGroup,
  type Organize,
  organizedEntries,
  pinnedConversations,
  projectLists,
  type SidebarMode,
  rowStatus,
  type RowStatus,
  type SidebarEntry,
  workspaceEntry,
  pinChanges,
  rowPinned,
  workspaceShownAgent,
  workspaceStatus,
} from '@aries/core/sidebar'
import { cn } from '@/lib/utils'
import { openInNewWindow } from '@/lib/window'
import {
  archiveAgent,
  client,
  markUnread,
  newChatIn,
  onNewChat,
  openAgent,
  openWorkspace,
  muteAgent,
  pinAgent,
  pinWorkspace,
  recoverWorkspace,
  renameAgent,
  renameWorkspace,
  setSidebarRows,
  showNewWorkspace,
  showPage,
  useApp,
} from '@/store/app'
import {
  expand,
  moveGroup,
  moveProject,
  removeGroup,
  setGroup,
  setOrganize,
  toggleCollapsed,
  useLayout,
} from '@/store/layout'
import { updateSettings, useSettings } from '@/store/settings'
import { useShell } from '@/store/shell'
import { followComputers, useHosts } from './hosts/store'
import { ComputerSection, OtherLists, RecentsOfAll, useComputers } from './SidebarComputers'
import { ensureTodoSubscription, useTodos } from './todos/store'
import { removeProject } from './pages/projectActions'
import { openPalette, openProjectSettings } from './pages/store'
import { labelTone, openFrameDialog } from './shell/dialogs'
import { openReportIssue } from './shell/Feedback'
import { openUpdate } from './pages/dialogStore'
import {
  closeWorkerView,
  globalAttentionSummary,
  ProviderStack,
  setTreeExpanded,
  SidebarTreeCollapsedCount,
  SidebarTreeLeading,
  SidebarWorkerTree,
  useOrchestration,
} from './orchestration'
import { useConversation } from './conversation/store'
import { StatusMark } from './shell/StatusMark'
import { focusLists, useFocus } from '@/store/focus'

const NO_SUBS: Subagent[] = []
const NO_AGENTS: Agent[] = []
const NO_COLORS: string[] = []

const workspaceShownCache = new WeakMap<Record<string, Agent>, Map<string, Agent | undefined>>()
const workspaceStatusCache = new WeakMap<Record<string, Agent>, Map<string, RowStatus>>()
const attentionSummaryCache = new WeakMap<Record<string, Agent>, ReturnType<typeof globalAttentionSummary>>()

function cachedWorkspaceShownAgent(w: Workspace, agents: Record<string, Agent>): Agent | undefined {
  let map = workspaceShownCache.get(agents)
  if (!map) {
    map = new Map()
    workspaceShownCache.set(agents, map)
  }
  if (map.has(w.id)) return map.get(w.id)
  const shown = workspaceShownAgent(w, agents)
  map.set(w.id, shown)
  return shown
}

function cachedWorkspaceStatus(w: Workspace, agents: Record<string, Agent>): RowStatus {
  let map = workspaceStatusCache.get(agents)
  if (!map) {
    map = new Map()
    workspaceStatusCache.set(agents, map)
  }
  const hit = map.get(w.id)
  if (hit !== undefined) return hit
  const status = workspaceStatus(w, agents)
  map.set(w.id, status)
  return status
}

function cachedAttentionSummary(agents: Record<string, Agent>): ReturnType<typeof globalAttentionSummary> {
  let summary = attentionSummaryCache.get(agents)
  if (!summary) {
    summary = globalAttentionSummary(agents)
    attentionSummaryCache.set(agents, summary)
  }
  return summary
}

const PULL_REQUESTS = ['inbox', 'pull-requests']
const INTEGRATIONS = ['integrations']
const PLUGINS = ['extensions', 'plugins']

function usePageId(ids: string[]): string | undefined {
  const pages = useRegistry((s) => s.pages)
  return ids.find((id) => pages.some((p) => p.id === id))
}

function useLists() {
  const projects = useApp((s) => s.projects)
  const workspaces = useApp((s) => s.workspaces)
  const agents = useApp((s) => s.agents)
  const open = useApp((s) => (s.view.kind === 'workspace' ? s.view.workspaceId : undefined))
  const order = useLayout((l) => l.projectOrder)
  return useMemo(() => ({ projects, workspaces, agents, order, open }), [projects, workspaces, agents, order, open])
}

export function currentSidebarEntries(): SidebarEntry[] {
  const { projects, workspaces, agents, view, providers } = useApp.getState()
  const { projectOrder, collapsed, organize } = useLayout.getState()
  const grouping = useApp.getState().sidebarGroups
  return organizedEntries(
    {
      projects,
      workspaces,
      agents,
      order: projectOrder,
      open: view.kind === 'workspace' ? view.workspaceId : undefined,
    },
    collapsed,
    organize,
    (id) => providers.find((p) => p.id === id)?.label ?? id,
    grouping,
  )
}

const GROUPS_KEPT_KEY = 'aries.custom-groups-kept'
const keepGroups = () => {
  try {
    if (useSettings.getState().customGroups) localStorage.setItem(GROUPS_KEPT_KEY, '1')
    if (localStorage.getItem(GROUPS_KEPT_KEY) === '1') return
  } catch {
    return
  }
  if (useLayout.getState().organize.mode === 'group' || useApp.getState().sidebarGroups.length > 0)
    updateSettings({ customGroups: true })
}
keepGroups()
useSettings.subscribe(keepGroups)
useApp.subscribe((s, prev) => {
  if (s.sidebarGroups !== prev.sidebarGroups) keepGroups()
})

const offGroups = () => {
  if (!useSettings.getState().customGroups && useLayout.getState().organize.mode === 'group')
    setOrganize({ mode: 'project' })
}
offGroups()
useSettings.subscribe(offGroups)

setSidebarRows(currentSidebarEntries)

export function openSidebarEntry(n: number): void {
  const entry = currentSidebarEntries()[n - 1]
  if (!entry) return
  if (entry.kind === 'conversation') openAgent(entry.agentId)
  else openWorkspace(entry.workspaceId)
}

function useCommandHeld(enabled: boolean): boolean {
  const [held, setHeld] = useState(false)
  useEffect(() => {
    if (!enabled) {
      setHeld(false)
      return
    }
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
  }, [enabled])
  return enabled && held
}

function SidebarNav({ focused }: { focused: boolean }) {
  const navKey = useApp((s) =>
    s.view.kind === 'new' && !s.view.scoped ? 'new' : s.view.kind === 'page' ? `page:${s.view.page}` : '',
  )
  const todoEnabled = useTodos((s) => s.enabled)
  if (focused) {
    return (
      <div className="px-2 pb-2">
        <NavItem icon={<Plus />} label={t('New')} active={navKey === 'new'} onClick={() => showNewWorkspace()} />
        <NavItem icon={<Search />} label={t('Search')} onClick={() => openPalette(true)} hint="⌘K" />
      </div>
    )
  }
  return (
    <div className="px-2 pb-2">
      <NavItem icon={<Plus />} label={t('New')} active={navKey === 'new'} onClick={() => showNewWorkspace()} />
      <NavItem icon={<Search />} label={t('Search')} onClick={() => openPalette(true)} hint="⌘K" />
      <NavItem
        icon={<CalendarClock />}
        label={t('Automations')}
        active={navKey === 'page:schedules'}
        onClick={() => showPage('schedules')}
      />
      <NavItem
        icon={<AppWindow />}
        label={t('Artifacts')}
        active={navKey === 'page:artifacts'}
        onClick={() => showPage('artifacts')}
      />
      {todoEnabled && (
        <NavItem
          icon={<ListTodo />}
          label={t('Todos')}
          active={navKey === 'page:todos'}
          onClick={() => showPage('todos')}
        />
      )}
    </div>
  )
}

export const Sidebar = memo(function Sidebar() {
  const focused = useFocus((s) => s.on)
  useEffect(() => {
    ensureTodoSubscription()
    followComputers()
  }, [])
  if (focused) {
    return (
      <aside className="flex h-full w-full flex-col text-sidebar-foreground" data-testid="sidebar" data-focus>
        <div className="drag h-10 shrink-0" />
        <HostLine />
        <SidebarNav focused />
        <FocusList />
        <Footer />
      </aside>
    )
  }
  return (
    <aside className="flex h-full w-full flex-col text-sidebar-foreground" data-testid="sidebar">
      <div className="drag h-10 shrink-0" />
      <HostLine />
      <SidebarNav focused={false} />
      <ProjectList />
      <Footer />
    </aside>
  )
})

const FOCUS_SECTIONS = [
  ['needs', 'Waiting for you'],
  ['running', 'Running'],
  ['done', 'Finished, unread'],
  ['rest', 'Everything else'],
] as const

function ProjectTag({ agent }: { agent: Agent }) {
  const name = useApp((s) => {
    const workspace = agent.workspaceId ? s.workspaces[agent.workspaceId] : undefined
    return workspace && (s.projects[workspace.projectId]?.name || workspace.projectName)
  })
  if (!name) return null
  return (
    <span
      className="mr-1.5 ml-1 max-w-[88px] shrink-0 truncate text-2xs text-muted-foreground"
      title={name}
      data-testid="row-project"
    >
      {name}
    </span>
  )
}

function FocusList() {
  const all = useLists()
  const lists = useMemo(() => focusLists(all), [all])
  const [restOpen, setRestOpen] = useState(false)
  const [folded, setFolded] = useState<string[]>([])
  const empty = !lists.needs.length && !lists.running.length && !lists.done.length && !lists.rest.length
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto pb-2" data-testid="focus-list">
      {empty && <div className="mx-4 mt-2 text-xs text-muted-foreground">{t('No conversations yet')}</div>}
      {FOCUS_SECTIONS.map(([key, title]) => {
        const list = lists[key]
        if (!list.length) return null
        const isFolded = key === 'rest' ? !restOpen : folded.includes(key)
        const toggle = () =>
          key === 'rest'
            ? setRestOpen((o) => !o)
            : setFolded((f) => (f.includes(key) ? f.filter((k) => k !== key) : [...f, key]))
        return (
          <div key={key} className="mb-3" data-testid={`focus-section-${key}`}>
            <SectionHeading title={`${t(title)} · ${list.length}`} folded={isFolded} onToggle={toggle} />
            {!isFolded && list.map((a) => <ConversationRow key={a.id} agent={a} extra={<ProjectTag agent={a} />} />)}
          </div>
        )
      })}
    </div>
  )
}

function NavItem({
  icon,
  label,
  active,
  onClick,
  hint,
}: {
  icon: ReactNode
  label: string
  active?: boolean
  onClick: () => void
  hint?: string
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className={cn(
        'mb-0.5 flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-base text-foreground transition-colors hover:bg-sidebar-accent/60 active:opacity-70 [&>svg]:size-(--icon-md) [&>svg]:shrink-0 [&>svg]:text-muted-foreground',
        active && 'bg-sidebar-accent hover:bg-sidebar-accent',
      )}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint && <span className="mr-0.5 text-2xs text-muted-foreground/70">{hint}</span>}
    </button>
  )
}

export function RowButton({
  icon,
  label,
  onClick,
  className,
}: {
  icon: ReactNode
  label: string
  onClick: () => void
  className?: string
}) {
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
        'flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/80 hover:bg-foreground/[0.07] hover:text-foreground [&>svg]:size-(--icon-sm)',
        className,
      )}
    >
      {icon}
    </button>
  )
}

const RightClicked = createContext(false)

export function MenuRow({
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
  const Item = useContext(RightClicked) ? ContextMenuItem : DropdownMenuItem
  return (
    <Item variant={danger ? 'destructive' : 'default'} onSelect={onSelect} className="items-start">
      {icon && <span className="mt-0.5 flex [&>svg]:size-(--icon-md)">{icon}</span>}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{label}</span>
        {description && <span className="truncate text-xs text-muted-foreground">{description}</span>}
      </span>
      {checked && <Check className="mt-0.5 ml-2 size-(--icon-md)" />}
    </Item>
  )
}

function MenuLine() {
  return useContext(RightClicked) ? <ContextMenuSeparator /> : <DropdownMenuSeparator />
}

function ConnMark() {
  const conn = useApp((s) => s.conn)
  return (
    <span className="flex size-4 shrink-0 items-center justify-center" data-conn={conn.status}>
      {conn.status === 'connecting' ? (
        <Spinner className="size-(--icon-sm)" />
      ) : (
        <span
          className={cn(
            'size-[7px] rounded-full',
            conn.status === 'open' ? 'bg-[var(--dot-success)]' : 'bg-[var(--dot-danger)]',
          )}
        />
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
  const myName = mySpace?.named ? mySpace.name : otherSpaces.length ? t('My space') : undefined
  const remote = current?.name ?? myName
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
              <span className="truncate text-base font-medium">{words}</span>
            </span>
            <ChevronsUpDown className="size-(--icon-sm) shrink-0 text-muted-foreground/70" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" style={{ width: width - 16 }}>
          <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">
            {otherSpaces.length ? t('Spaces on this Mac') : t('Hosts')}
          </DropdownMenuLabel>
          <MenuRow
            icon={<Cpu />}
            label={myName ?? t('This Mac')}
            checked={!hosts?.current}
            onSelect={() => void window.aries.hosts?.switchTo(null)}
          />
          {otherSpaces.map((s) => (
            <MenuRow
              key={s.id}
              icon={<Folder />}
              label={s.name}
              checked={s.current}
              onSelect={() => void window.aries.hosts.switchTo(s.id)}
            />
          ))}
          <MenuRow
            icon={<FolderPlus />}
            label={t('New space…')}
            onSelect={() => openFrameDialog({ kind: 'new-space' })}
          />
          {!!hosts?.hosts.length && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">
                {t('Other computers')}
              </DropdownMenuLabel>
              {hosts.hosts.map((h) => (
                <MenuRow
                  key={h.id}
                  icon={<Server />}
                  label={h.name}
                  checked={h.current}
                  onSelect={() => void window.aries.hosts.switchTo(h.id)}
                />
              ))}
            </>
          )}
          <DropdownMenuSeparator />
          <MenuRow icon={<Plus />} label={t('Add host…')} onSelect={() => openFrameDialog({ kind: 'add-host' })} />
          <MenuRow
            icon={<Link2 />}
            label={t('Pair a device…')}
            onSelect={() => showPage('settings', { tab: 'connections', pair: String(Date.now()) })}
          />
          {mySpace && (!current || hosts?.spaces.some((s) => s.id === current.id)) && (
            <MenuRow
              icon={<Pencil />}
              label={t('Rename this space…')}
              onSelect={() =>
                openFrameDialog({
                  kind: 'rename-space',
                  id: current?.id ?? null,
                  name: current?.name ?? myName ?? mySpace.name,
                })
              }
            />
          )}
          {current?.id && !hosts?.spaces.some((s) => s.id === current.id) && (
            <>
              <MenuRow
                icon={<Pencil />}
                label={t('Rename this host…')}
                onSelect={() => openFrameDialog({ kind: 'rename-host', id: current.id!, name: current.name })}
              />
              <MenuRow
                icon={<Trash2 />}
                danger
                label={t('Remove this host')}
                onSelect={() => void window.aries.hosts.remove(current.id!)}
              />
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

const MODE_TITLE: Record<SidebarMode, string> = {
  project: 'Projects',
  agent: 'Conversations by agent',
  list: 'Recents',
  group: 'Groups',
}

function ProjectsHeading({ always = false }: { always?: boolean }) {
  const organize = useLayout((l) => l.organize)
  const bare = organize.mode === 'project'
  if (bare && !always) return null
  return (
    <div
      className={cn('mx-2 mb-0.5 flex shrink-0 items-center gap-0 pr-1 pl-2', bare ? 'h-6' : 'h-8')}
      data-testid="projects-heading"
    >
      {bare ? (
        <span className="flex-1" />
      ) : (
        <span className="flex-1 text-xs font-medium text-muted-foreground">{t(MODE_TITLE[organize.mode])}</span>
      )}
      <OrganizeMenu organize={organize} />
      {bare && <RowButton icon={<Plus />} label={t('New conversation')} onClick={() => showNewWorkspace()} />}
      {organize.mode === 'group' && (
        <RowButton icon={<Plus />} label={t('New group…')} onClick={() => openFrameDialog({ kind: 'new-group' })} />
      )}
    </div>
  )
}

function OrganizeMenuContent({ organize }: { organize: Organize }) {
  const providers = useApp((s) => s.providers)
  const agents = useApp((s) => s.agents)
  const display = useSettings((s) => s.orchestrationDisplay)
  const showCompleted = useSettings((s) => s.showCompletedSubtasks)
  const sortOrder = useSettings((s) => s.subtaskSortOrder)
  const custom = useSettings((s) => s.customGroups)
  const used = useMemo(() => new Set(Object.values(agents).map((a) => a.provider)), [agents])
  const choices = providers.filter((p) => used.has(p.id))
  const pick = (label: string, checked: boolean, onSelect: () => void, icon?: ReactNode) => (
    <MenuRow key={label} icon={icon} label={label} checked={checked} onSelect={onSelect} />
  )
  return (
    <>
      {organize.mode === 'group' && (
        <>
          <MenuRow icon={<Plus />} label={t('New group…')} onSelect={() => openFrameDialog({ kind: 'new-group' })} />
          <DropdownMenuSeparator />
        </>
      )}
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className="gap-2 text-sm">
          <PanelLeft className="size-(--icon-md) text-muted-foreground" />
          {t('Organize sidebar')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-44">
          {pick(t('By project'), organize.mode === 'project', () => setOrganize({ mode: 'project' }), <Folder />)}
          {pick(t('By agent'), organize.mode === 'agent', () => setOrganize({ mode: 'agent' }), <Bot />)}
          {pick(t('In one list'), organize.mode === 'list', () => setOrganize({ mode: 'list' }), <List />)}
          {custom && pick(t('By group'), organize.mode === 'group', () => setOrganize({ mode: 'group' }), <Users />)}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className="gap-2 text-sm">
          <ArrowDownUp className="size-(--icon-md) text-muted-foreground" />
          {t('Sort by')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-44">
          {pick(t('Last updated'), organize.sort === 'updated', () => setOrganize({ sort: 'updated' }))}
          {pick(t('Date created'), organize.sort === 'created', () => setOrganize({ sort: 'created' }))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className="gap-2 text-sm">
          <MessageSquare className="size-(--icon-md) text-muted-foreground" />
          {t('Agent type')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-44">
          {pick(t('All agents'), organize.agent === 'all', () => setOrganize({ agent: 'all' }))}
          {choices.map((p) => pick(p.label, organize.agent === p.id, () => setOrganize({ agent: p.id })))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSeparator />
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className="gap-2 text-sm">
          <GitFork className="size-(--icon-md) text-muted-foreground" />
          {t('Subtasks')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-44">
          {pick(t('In conversation'), display === 'inline', () => updateSettings({ orchestrationDisplay: 'inline' }))}
          {pick(t('Sidebar tree'), display === 'sidebar-tree', () =>
            updateSettings({ orchestrationDisplay: 'sidebar-tree' }),
          )}
          <DropdownMenuSeparator />
          {pick(t('Show completed sub-agents'), showCompleted, () =>
            updateSettings({ showCompletedSubtasks: !showCompleted }),
          )}
          <DropdownMenuSeparator />
          {pick(t('Ascending'), sortOrder === 'asc', () => updateSettings({ subtaskSortOrder: 'asc' }))}
          {pick(t('Descending'), sortOrder === 'desc', () => updateSettings({ subtaskSortOrder: 'desc' }))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    </>
  )
}

function OrganizeMenu({ organize }: { organize: Organize }) {
  const [open, setOpen] = useState(false)
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('Organize sidebar')}
          title={t('Organize sidebar')}
          className="flex size-6 items-center justify-center rounded-md text-muted-foreground/80 hover:bg-foreground/[0.07] hover:text-foreground data-[state=open]:bg-foreground/[0.07]"
        >
          <SlidersHorizontal className="size-(--icon-sm)" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52">
        {open && <OrganizeMenuContent organize={organize} />}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

type Badges = Map<string, number>

function ProjectList() {
  const computers = useComputers()
  const organize = useLayout((l) => l.organize)
  if (computers.length < 2) return <OwnLists />
  return (
    <div
      className="scroll-thin min-h-0 flex-1 overflow-y-auto pb-2"
      data-testid="project-list"
      data-organize={organize.mode}
    >
      {organize.mode === 'list' ? (
        <RecentsOfAll computers={computers} heading={<ProjectsHeading />} />
      ) : (
        computers.map((c) => (
          <ComputerSection key={c.id ?? 'mac'} computer={c}>
            {c.current ? <OwnLists among /> : <OtherLists computer={c} />}
          </ComputerSection>
        ))
      )}
    </div>
  )
}

function OwnLists({ among = false }: { among?: boolean }) {
  const all = useLists()
  const collapsed = useLayout((l) => l.collapsed)
  const organize = useLayout((l) => l.organize)
  const grouping = useApp((s) => s.sidebarGroups)
  const providers = useApp((s) => s.providers)
  const label = useMemo(() => (id: string) => providers.find((p) => p.id === id)?.label ?? id, [providers])
  const lists = useMemo(() => projectLists(all, organize), [all, organize])
  const groups = useMemo(() => groupsOf(lists), [lists])
  const rest = useMemo(
    () => (organize.mode === 'project' ? [] : conversationGroups(all, organize, label, grouping)),
    [all, organize, label, grouping],
  )
  const pinnedByConversation = useMemo(
    () => (organize.mode === 'project' ? [] : pinnedConversations(all, organize)),
    [all, organize],
  )
  const numbers = useSettings((s) => s.numberShortcuts)
  const held = useCommandHeld(numbers)
  const badges = useMemo(() => {
    const map: Badges = new Map()
    if (!held || !numbers) return map
    organizedEntries(all, collapsed, organize, label, grouping)
      .slice(0, 9)
      .forEach((e, i) => map.set(e.kind === 'conversation' ? `a:${e.agentId}` : `w:${e.workspaceId}`, i + 1))
    return map
  }, [held, numbers, all, collapsed, organize, label, grouping])

  useEffect(() => onNewChat((projectId) => expand(projectId)), [])

  const nothing =
    organize.mode === 'project'
      ? groups.length === 0
      : rest.every((g) => g.agents.length === 0 && !g.group) && pinnedByConversation.length === 0
  if (nothing) {
    return (
      <div className={cn('flex flex-col', !among && 'min-h-0 flex-1')}>
        <ProjectsHeading always />
        <ServiceStatus />
      </div>
    )
  }
  const pinned = groups.find((g) => !g.project)
  const projects = groups.filter((g) => g.project)
  const order = projects.map((p) => p.project!.id)
  const shown = (
    <>
      {organize.mode === 'project' && pinned && (
        <PinnedGroup group={pinned} folded={collapsed.includes('pinned')} badges={badges} agents={lists.agents} />
      )}
      {organize.mode !== 'project' && pinnedByConversation.length > 0 && (
        <ConversationSection
          group={{ key: 'pinned', title: 'Pinned', agents: pinnedByConversation }}
          folded={collapsed.includes('pinned')}
          badges={badges}
        />
      )}
      <ProjectsHeading />
      {organize.mode === 'project' ? (
        <SortableProjects order={order}>
          {projects.map((g) => (
            <ProjectGroup
              key={g.project!.id}
              group={g}
              folded={collapsed.includes(g.project!.id)}
              badges={badges}
              agents={lists.agents}
            />
          ))}
        </SortableProjects>
      ) : organize.mode === 'group' ? (
        <>
          <SortableGroups order={rest.flatMap((g) => (g.group ? [g.group.id] : []))}>
            {rest
              .filter((g) => g.group)
              .map((g) => (
                <SortableSection key={g.key} group={g} folded={collapsed.includes(g.key)} badges={badges} />
              ))}
          </SortableGroups>
          {rest
            .filter((g) => !g.group)
            .map((g) => (
              <ConversationSection key={g.key} group={g} folded={collapsed.includes(g.key)} badges={badges} />
            ))}
        </>
      ) : (
        rest.map((g) =>
          organize.mode === 'list' ? (
            <div key={g.key} data-testid="conversation-list">
              {g.agents.map((a) => (
                <ConversationRow key={a.id} agent={a} badge={badges.get(`a:${a.id}`)} />
              ))}
            </div>
          ) : (
            <ConversationSection key={g.key} group={g} folded={collapsed.includes(g.key)} badges={badges} />
          ),
        )
      )}
    </>
  )
  if (among) return shown
  return (
    <div
      className="scroll-thin min-h-0 flex-1 overflow-y-auto pb-2"
      data-testid="project-list"
      data-organize={organize.mode}
    >
      {shown}
    </div>
  )
}

export function SectionHeading({
  title,
  count,
  folded,
  onToggle,
  menu,
  handle,
}: {
  title: string
  count?: number
  folded: boolean
  onToggle: () => void
  menu?: ReactNode
  handle?: DragHandle
}) {
  if (menu) {
    return (
      <div className="group/section relative">
        <SectionHeading title={title} count={count} folded={folded} onToggle={onToggle} handle={handle} />
        <div className="absolute top-1 right-3 opacity-0 transition-opacity group-hover/section:opacity-100 has-[[data-state=open]]:opacity-100 has-focus-visible:opacity-100">
          {menu}
        </div>
      </div>
    )
  }
  return (
    <button
      type="button"
      ref={handle?.ref}
      {...handle?.attributes}
      {...handle?.listeners}
      aria-label={title}
      aria-expanded={!folded}
      aria-roledescription={handle ? t('Group, can be dragged into another place') : undefined}
      onClick={onToggle}
      onKeyDown={(e) => {
        if (e.key === 'Enter') return
        handle?.listeners?.onKeyDown?.(e)
      }}
      className="group/heading mx-2 mb-0.5 flex h-8 w-[calc(100%-1rem)] items-center gap-1 rounded-lg px-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <span className="truncate text-xs font-medium text-muted-foreground transition-colors group-hover/heading:text-foreground">
        {title}
      </span>
      <ChevronDown
        className={cn(
          'size-(--icon-sm) shrink-0 text-muted-foreground opacity-0 transition-[opacity,transform] group-hover/heading:opacity-100 group-focus-visible/heading:opacity-100',
          folded && '-rotate-90',
          folded && count === undefined && 'opacity-100',
        )}
      />
      {!!count && (
        <span
          data-testid="section-count"
          className="ml-auto shrink-0 text-2xs text-muted-foreground/60 tabular-nums transition-opacity group-hover/section:opacity-0 group-has-[[data-state=open]]/section:opacity-0 group-has-[[data-testid=group-menu]:focus-visible]/section:opacity-0"
        >
          {count}
        </span>
      )}
    </button>
  )
}

const DRAGGED = 'application/x-aries-agent'

type DragHandle = {
  ref: (el: HTMLElement | null) => void
  attributes: ReturnType<typeof useSortable>['attributes']
  listeners: ReturnType<typeof useSortable>['listeners']
}

function SortableGroups({ order, children }: { order: string[]; children: ReactNode }) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return
    moveGroup(String(active.id), order.indexOf(String(over.id)))
  }
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis, restrictToParentElement]}
      onDragEnd={onDragEnd}
    >
      <SortableContext items={order} strategy={verticalListSortingStrategy}>
        <div>{children}</div>
      </SortableContext>
    </DndContext>
  )
}

function SortableSection(props: { group: ConversationGroup; folded: boolean; badges: Badges }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: props.group.group!.id,
  })
  return (
    <ConversationSection
      {...props}
      sortable={{
        ref: setNodeRef,
        style: {
          transform: CSS.Translate.toString(transform),
          transition,
          position: 'relative',
          zIndex: isDragging ? 10 : undefined,
        },
        dragging: isDragging,
        handle: { ref: setActivatorNodeRef, attributes, listeners },
      }}
    />
  )
}

function ConversationSection({
  group,
  folded,
  badges,
  sortable,
}: {
  group: ConversationGroup
  folded: boolean
  badges: Badges
  sortable?: {
    ref: (el: HTMLElement | null) => void
    style: CSSProperties
    dragging: boolean
    handle: DragHandle
  }
}) {
  const own = group.group
  const target = !!own || group.key === 'ungrouped'
  const [over, setOver] = useState(false)
  const carries = (e: DragEvent) => target && e.dataTransfer.types.includes(DRAGGED)
  return (
    <div
      ref={sortable?.ref}
      style={sortable?.style}
      className={cn(
        'mb-3 rounded-lg transition-colors',
        over && 'bg-sidebar-accent/60 ring-1 ring-primary/40',
        sortable?.dragging && 'bg-sidebar shadow-sm',
      )}
      data-testid="sidebar-section"
      data-group={own?.id}
      onDragOver={(e) => {
        if (!carries(e)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        setOver(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false)
      }}
      onDrop={(e) => {
        setOver(false)
        const id = carries(e) ? e.dataTransfer.getData(DRAGGED) : ''
        if (!id) return
        e.preventDefault()
        setGroup(id, own?.id ?? null)
        if (own) expand(group.key)
      }}
    >
      <SectionHeading
        title={own ? own.name : t(group.title)}
        count={group.agents.length}
        folded={folded}
        onToggle={() => toggleCollapsed(group.key)}
        menu={own && <GroupMenu group={own} />}
        handle={sortable?.handle}
      />
      {!folded && (
        <div>
          {group.agents.map((a) => (
            <ConversationRow key={a.id} agent={a} badge={badges.get(`a:${a.id}`)} />
          ))}
        </div>
      )}
    </div>
  )
}

function GroupMenu({ group }: { group: UserGroup }) {
  const groups = useApp((s) => s.sidebarGroups)
  const at = groups.findIndex((g) => g.id === group.id)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('More')}
          data-testid="group-menu"
          className="flex size-6 items-center justify-center rounded-md text-muted-foreground/80 hover:bg-foreground/[0.07] hover:text-foreground"
        >
          <Ellipsis className="size-(--icon-sm)" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <MenuRow
          icon={<Pencil />}
          label={t('Rename')}
          onSelect={() => openFrameDialog({ kind: 'rename-group', id: group.id, name: group.name })}
        />
        {at > 0 && <MenuRow icon={<ArrowUp />} label={t('Move up')} onSelect={() => moveGroup(group.id, at - 1)} />}
        {at < groups.length - 1 && (
          <MenuRow icon={<ArrowDown />} label={t('Move down')} onSelect={() => moveGroup(group.id, at + 1)} />
        )}
        <DropdownMenuSeparator />
        <MenuRow
          icon={<Trash2 />}
          label={t('Delete group')}
          description={t('Its conversations stay, ungrouped')}
          danger
          onSelect={() => removeGroup(group.id)}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function MoveToGroup({ agent }: { agent: Agent }) {
  const groups = useApp((s) => s.sidebarGroups)
  const right = useContext(RightClicked)
  const Sub = right ? ContextMenuSub : DropdownMenuSub
  const Trigger = right ? ContextMenuSubTrigger : DropdownMenuSubTrigger
  const Content = right ? ContextMenuSubContent : DropdownMenuSubContent
  const current = groupOf(groups, agent)
  return (
    <Sub>
      <Trigger className="gap-2">
        <FolderInput className="size-(--icon-md) text-muted-foreground" />
        {t('Move to group')}
      </Trigger>
      <Content className="max-h-80 min-w-44 overflow-y-auto">
        {groups.map((g) => (
          <MenuRow key={g.id} label={g.name} checked={current?.id === g.id} onSelect={() => setGroup(agent.id, g.id)} />
        ))}
        {current && <MenuRow label={t('No group')} onSelect={() => setGroup(agent.id, null)} />}
        {groups.length > 0 && <MenuLine />}
        <MenuRow
          icon={<Plus />}
          label={t('New group…')}
          onSelect={() => openFrameDialog({ kind: 'new-group', agentId: agent.id })}
        />
      </Content>
    </Sub>
  )
}

function PinnedGroup({
  group,
  folded,
  badges,
  agents,
}: {
  group: Group
  folded: boolean
  badges: Badges
  agents: Record<string, Agent>
}) {
  return (
    <div className="mb-3">
      <SectionHeading
        title={t('Pinned')}
        count={group.conversations.length + group.workspaces.length}
        folded={folded}
        onToggle={() => toggleCollapsed('pinned')}
      />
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
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis, restrictToParentElement]}
      onDragEnd={onDragEnd}
    >
      <SortableContext items={order} strategy={verticalListSortingStrategy}>
        <div>{children}</div>
      </SortableContext>
    </DndContext>
  )
}

function ProjectGroup({
  group,
  folded,
  badges,
  agents,
}: {
  group: Group
  folded: boolean
  badges: Badges
  agents: Record<string, Agent>
}) {
  const project = group.project!
  const organize = useLayout((l) => l.organize)
  const openWs = useApp((s) => (s.view.kind === 'workspace' ? s.view.workspaceId : undefined))
  const hasDraft = useApp((s) => s.view.kind === 'new' && !!s.view.scoped && s.view.projectId === project.id)
  const hasItems = hasDraft || group.workspaces.some((w) => workspaceEntry(w, agents, openWs).kind !== 'none')
  const isOpen = hasItems && !folded
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: project.id,
  })

  const onHeaderClick = () => {
    if (!hasItems) {
      if (project.rootPath) {
        expand(project.id)
        newChatIn(project.id)
      }
      return
    }
    toggleCollapsed(project.id)
  }

  return (
    <div
      data-project={project.id}
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
        position: 'relative',
        zIndex: isDragging ? 10 : undefined,
      }}
    >
      <div
        data-project-row={project.id}
        className={cn(
          'group mx-2 mb-0.5 flex h-8 cursor-default items-center gap-2 rounded-lg pr-1 pl-2 transition-colors select-none hover:bg-sidebar-accent/60 has-[[aria-roledescription]:focus-visible]:ring-2 has-[[aria-roledescription]:focus-visible]:ring-ring/40',
          isDragging && 'bg-sidebar-accent shadow-sm',
        )}
      >
        <div
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          role="button"
          aria-label={project.name}
          aria-expanded={hasItems ? isOpen : undefined}
          aria-roledescription={t('Project, can be dragged into another place')}
          onClick={onHeaderClick}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !isDragging) {
              e.preventDefault()
              onHeaderClick()
              return
            }
            listeners?.onKeyDown?.(e)
          }}
          className="flex h-8 min-w-0 flex-1 items-center gap-2 outline-none"
          title={project.rootPath}
        >
          <span className="relative flex size-(--icon-md) shrink-0 items-center justify-center">
            {hasItems ? (
              <>
                {isOpen ? (
                  <FolderOpen className="size-(--icon-md) text-muted-foreground/75 group-has-focus-visible:hidden group-hover:hidden" />
                ) : (
                  <Folder className="size-(--icon-md) text-muted-foreground/75 group-has-focus-visible:hidden group-hover:hidden" />
                )}
                <ChevronDown
                  className={cn(
                    'hidden size-(--icon-sm) text-muted-foreground group-has-focus-visible:block group-hover:block',
                    folded && '-rotate-90',
                  )}
                />
              </>
            ) : (
              <Folder className="size-(--icon-md) text-muted-foreground/55 transition-colors group-hover:text-muted-foreground" />
            )}
          </span>
          <span
            className={cn(
              'min-w-0 flex-1 truncate text-sm font-medium transition-colors group-hover:text-foreground',
              hasItems ? 'text-muted-foreground' : 'text-muted-foreground/75',
            )}
          >
            {project.name}
          </span>
        </div>
        <div
          data-row-actions
          className="flex items-center opacity-0 transition-opacity group-has-focus-visible:opacity-100 group-hover:opacity-100 has-[[data-state=open]]:opacity-100"
        >
          <OrganizeMenu organize={organize} />
          <RowButton
            icon={<Plus />}
            label={t('New workspace in project')}
            onClick={() => project.rootPath && newChatIn(project.id)}
          />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t('Project actions')}
                className="flex size-6 items-center justify-center rounded-md text-muted-foreground/80 hover:bg-foreground/[0.07]"
              >
                <Ellipsis className="size-(--icon-sm)" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <MenuRow
                icon={<Settings2 />}
                label={t('Project settings')}
                onSelect={() => openProjectSettings(project)}
              />
              <MenuRow
                icon={<Pencil />}
                label={t('Rename')}
                onSelect={() => openFrameDialog({ kind: 'rename-project', id: project.id, name: project.name })}
              />
              <DropdownMenuSeparator />
              <MenuRow
                icon={<Trash2 />}
                danger
                label={t('Remove from Aries')}
                onSelect={() => removeProject(project.id)}
              />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {isOpen && (
        <div className="ml-[16px]">
          <DraftRow project={project} />
          {group.workspaces.map((w) => (
            <WorkspaceEntry key={w.id} workspace={w} badges={badges} agents={agents} />
          ))}
        </div>
      )}
    </div>
  )
}

function DraftRow({ project }: { project: Project }) {
  const here = useApp((s) => s.view.kind === 'new' && !!s.view.scoped && s.view.projectId === project.id)
  if (!here) return null
  return (
    <div
      className="mx-2 mb-0.5 flex h-8 items-center gap-2 rounded-lg bg-sidebar-accent pr-[8.5px] pl-2"
      data-testid="draft-row"
    >
      <span className="min-w-0 flex-1 truncate text-base">{t('New conversation')}</span>
      <span className="flex w-[15px] items-center justify-center">
        <SquarePen className="size-(--icon-sm) text-muted-foreground" />
      </span>
    </div>
  )
}

function WorkspaceEntry({
  workspace,
  badges,
  agents,
}: {
  workspace: Workspace
  badges: Badges
  agents: Record<string, Agent>
}) {
  const open = useApp((s) => (s.view.kind === 'workspace' ? s.view.workspaceId : undefined))
  const [limit, setLimit] = useState(CONVERSATIONS_SHOWN)
  const sort = useLayout((l) => l.organize.sort)
  const entry = workspaceEntry(workspace, agents, open, sort)
  if (entry.kind === 'none') return null
  if (entry.kind === 'workspace') return <WorkspaceRow workspace={workspace} badge={badges.get(`w:${workspace.id}`)} />
  const more = entry.agents.length - limit
  return (
    <div>
      {entry.agents.slice(0, limit).map((a) => (
        <ConversationRow key={a.id} agent={a} workspace={workspace} badge={badges.get(`a:${a.id}`)} />
      ))}
      {more > 0 && (
        <button
          type="button"
          onClick={() => setLimit((l) => l + 20)}
          className="mx-2 mb-0.5 flex h-8 w-[calc(100%-1rem)] items-center rounded-lg pl-2 text-xs text-muted-foreground hover:bg-sidebar-accent/60"
        >
          {tf('Show {} more', more)}
        </button>
      )}
    </div>
  )
}

function NumberBadge({ n }: { n?: number }) {
  if (!n) return null
  return (
    <span className="mr-1 ml-auto flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded bg-foreground/[0.08] px-[5px] text-2xs font-medium text-muted-foreground">
      ⌘{n}
    </span>
  )
}

export function Row({
  selected,
  activeChild = false,
  onOpen,
  leading,
  leadingAction,
  title,
  status,
  statusTitle,
  muted,
  badge,
  extra,
  collapsedBadge,
  actions,
  menu,
  testId,
  dragId,
  onRename,
}: {
  selected: boolean
  activeChild?: boolean
  onOpen: (event: MouseEvent) => void
  leading?: ReactNode
  leadingAction?: ReactNode
  title: string
  status: RowStatus
  statusTitle?: string
  muted?: boolean
  badge?: number
  extra?: ReactNode
  collapsedBadge?: ReactNode
  actions: ReactNode
  menu: ReactNode
  testId: string
  dragId?: string
  onRename?: (name: string) => void
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  return (
    <div
      className={cn('mx-2 mb-0.5 rounded-lg transition-colors', selected && 'bg-sidebar-accent')}
      data-testid={testId}
      draggable={(!!dragId && !editing) || undefined}
      onDragStart={
        dragId && !editing
          ? (e) => {
              e.dataTransfer.setData(DRAGGED, dragId)
              e.dataTransfer.effectAllowed = 'move'
            }
          : undefined
      }
      data-status={status}
      data-selected={selected || undefined}
    >
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div className="group flex h-8 items-center rounded-lg pr-1 pl-2 transition-colors hover:bg-sidebar-accent/60 data-[state=open]:bg-sidebar-accent/60">
            {leadingAction}
            {editing && onRename ? (
              <div className="flex h-full min-w-0 flex-1 items-center gap-2">
                {!leadingAction && leading}
                <RowTitleField
                  title={title}
                  onDone={(name) => {
                    setEditing(false)
                    if (name) onRename(name)
                  }}
                />
              </div>
            ) : (
              <button
                type="button"
                onClick={onOpen}
                onDoubleClick={onRename ? () => setEditing(true) : undefined}
                className={cn(
                  'flex h-full min-w-0 flex-1 items-center gap-2 text-left',
                  status === 'idle' && !badge && !extra && !collapsedBadge && 'pr-1',
                )}
              >
                {!leadingAction && leading}
                <span className={cn('min-w-0 flex-1 truncate text-base text-foreground', activeChild && 'font-medium')}>
                  {title}
                </span>
                {muted && (
                  <BellOff
                    className="size-(--icon-xs) shrink-0 text-muted-foreground/70"
                    aria-label={t('Notifications muted')}
                    data-testid="row-muted"
                  />
                )}
                <NumberBadge n={badge} />
              </button>
            )}
            {extra}
            {!badge && !editing && (
              <div
                className={cn(
                  'flex shrink-0 items-center overflow-hidden transition-opacity',
                  menuOpen
                    ? 'max-w-[200px] opacity-100'
                    : 'max-w-0 opacity-0 group-has-focus-visible:max-w-[200px] group-has-focus-visible:opacity-100 group-hover:max-w-[200px] group-hover:opacity-100',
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
                      <Ellipsis className="size-(--icon-sm)" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">{menu}</DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}
            {!badge && collapsedBadge && (
              <span
                className={cn(
                  'flex shrink-0 items-center overflow-hidden transition-opacity group-has-focus-visible:max-w-0 group-has-focus-visible:opacity-0 group-hover:max-w-0 group-hover:opacity-0',
                  menuOpen ? 'max-w-0 opacity-0' : 'max-w-[44px]',
                )}
              >
                {collapsedBadge}
              </span>
            )}
            {!badge && status !== 'idle' && (
              <span
                className={cn(
                  'pointer-events-none flex shrink-0 items-center overflow-hidden transition-opacity group-has-focus-visible:max-w-0 group-has-focus-visible:opacity-0 group-hover:max-w-0 group-hover:opacity-0',
                  menuOpen ? 'max-w-0 opacity-0' : 'max-w-[19.5px]',
                )}
              >
                <StatusMark status={status} title={statusTitle} className="mr-[4.5px]" />
              </span>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <RightClicked.Provider value>{menu}</RightClicked.Provider>
        </ContextMenuContent>
      </ContextMenu>
    </div>
  )
}

function RowTitleField({ title, onDone }: { title: string; onDone: (name: string | null) => void }) {
  const [typed, setTyped] = useState(title)
  const field = useRef<HTMLInputElement>(null)
  const done = useRef(false)
  const finish = (keep: boolean) => {
    if (done.current) return
    done.current = true
    const name = typed.trim()
    onDone(keep && name && name !== title ? name : null)
  }
  useEffect(() => field.current?.select(), [])
  return (
    <input
      ref={field}
      autoFocus
      value={typed}
      aria-label={t('Rename')}
      onChange={(e) => setTyped(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Enter') finish(true)
        else if (e.key === 'Escape') finish(false)
      }}
      className="-ml-1 h-6 min-w-0 flex-1 rounded-md border border-ring/60 bg-background px-1 text-base text-foreground outline-none ring-[3px] ring-ring/20"
      data-testid="row-title-field"
    />
  )
}

function PinActions({
  pinned,
  onPin,
  onArchive,
}: {
  pinned: boolean
  onPin: (pinned: boolean) => void
  onArchive: () => void
}) {
  return (
    <>
      <RowButton
        icon={pinned ? <PinOff /> : <Pin />}
        label={pinned ? t('Unpin') : t('Pin')}
        onClick={() => onPin(!pinned)}
      />
      <RowButton icon={<Archive />} label={t('Archive')} onClick={onArchive} />
    </>
  )
}

export function MuteRow({ muted, onMute }: { muted: boolean; onMute: (muted: boolean) => void }) {
  return (
    <MenuRow
      icon={muted ? <Bell /> : <BellOff />}
      label={muted ? t('Unmute notifications') : t('Mute notifications')}
      description={muted ? undefined : t('Still notifies for questions, approvals and failures')}
      onSelect={() => onMute(!muted)}
    />
  )
}

function pinRow(row: { agent?: Agent; workspace?: Workspace }, pinned: boolean): void {
  const changes = pinChanges(row, pinned)
  for (const [id, p] of changes.agents) pinAgent(id, p)
  for (const [id, p] of changes.workspaces) pinWorkspace(id, p)
}

function RowMenu({
  agent,
  onRename,
  pinned,
  onPin,
  workspaceId,
  archive,
}: {
  agent?: Agent
  onRename: () => void
  pinned: boolean
  onPin: (pinned: boolean) => void
  workspaceId?: string
  archive: ReactNode
}) {
  const custom = useSettings((s) => s.customGroups)
  return (
    <>
      {agent && (
        <MenuRow
          icon={<AppWindow />}
          label={t('Open conversation in new window')}
          onSelect={() => openInNewWindow(agent.id)}
        />
      )}
      <MenuRow icon={<Pencil />} label={t('Rename')} onSelect={onRename} />
      <MenuRow
        icon={pinned ? <PinOff /> : <Pin />}
        label={pinned ? t('Unpin') : t('Pin')}
        onSelect={() => onPin(!pinned)}
      />
      {agent && <MuteRow muted={!!agent.muted} onMute={(m) => muteAgent(agent.id, m)} />}
      {agent && custom && <MoveToGroup agent={agent} />}
      {workspaceId && (
        <>
          <MenuLine />
          <MenuRow icon={<CircleDot />} label={t('Mark as unread')} onSelect={() => markUnread(workspaceId)} />
          <MenuRow
            icon={<Layers />}
            label={t('Labels…')}
            onSelect={() => openFrameDialog({ kind: 'labels', workspaceId })}
          />
          <MenuRow
            icon={<RotateCw />}
            label={t('Recover files')}
            description={t('If its folder went missing')}
            onSelect={() => recoverWorkspace(workspaceId)}
          />
        </>
      )}
      <MenuLine />
      {archive}
    </>
  )
}

export const continuesAt = (agent?: Agent): string | undefined =>
  agent?.continueAt ? tf('Continues by itself at {}', chatTime(agent.continueAt, undefined, isZh())) : undefined

export const ConversationRow = memo(function ConversationRow({
  agent,
  workspace,
  badge,
  extra,
}: {
  agent: Agent
  workspace?: Workspace
  badge?: number
  extra?: ReactNode
}) {
  const workers = useApp(useShallow((s) => supervisedWorkersOf(s.agents, agent.id)))
  const status = useApp((s) => rowStatus(agent, s.agents))
  const display = useSettings((s) => s.orchestrationDisplay)
  const showCompleted = useSettings((s) => s.showCompletedSubtasks)
  const openWorker = useOrchestration((s) => (s.openWorker?.parentId === agent.id ? s.openWorker : null))
  const openSub = useConversation((s) => (s.openSub?.parentId === agent.id ? s.openSub : null))
  const subs = useConversation((s) => s.subagents[agent.id] ?? NO_SUBS)
  const userExpanded = useOrchestration((s) => s.treeExpanded[agent.id] ?? null)
  const setUserExpanded = (expanded: boolean | null) => setTreeExpanded(agent.id, expanded)
  const hasOpenChild = !!openWorker || !!openSub
  const isCurrentAgent = useApp(
    (s) => s.view.kind === 'workspace' && s.view.agentId === agent.id && s.drafting !== s.view.workspaceId,
  )
  const tree = useMemo(() => {
    const selectedChild: ChildRef | null = isCurrentAgent
      ? openSub
        ? { kind: 'native', parentId: agent.id, id: openSub.id }
        : openWorker
          ? { kind: 'worker', parentId: agent.id, id: openWorker.workerId }
          : null
      : null
    return selectSidebarTreeChildren(agent.id, agent, workers, subs, { showCompleted, selectedChild })
  }, [agent, workers, subs, showCompleted, isCurrentAgent, openSub, openWorker])
  const showTree = display === 'sidebar-tree' && tree.totalCount > 0
  const pinned = rowPinned({ agent, workspace })
  const selected = isCurrentAgent && !hasOpenChild
  const treeExpanded = userExpanded ?? (showCompleted ? true : tree.hasAttention)
  const toggleTree = () => setUserExpanded(!treeExpanded)
  const title = conversationTitle(agent)
  const dragGroups = useLayout((l) => l.organize.mode === 'group')
  const leadingMark = (
    <ProviderStack agent={agent} size={18} ringClass={selected ? 'ring-sidebar-accent' : 'ring-sidebar'} />
  )
  return (
    <>
      <Row
        testId="conversation-row"
        dragId={dragGroups ? agent.id : undefined}
        selected={selected}
        activeChild={isCurrentAgent && hasOpenChild}
        onOpen={(e) => {
          if (e.metaKey) return openInNewWindow(agent.id)
          closeWorkerView()
          openAgent(agent.id)
        }}
        leading={showTree ? undefined : leadingMark}
        leadingAction={
          showTree ? (
            <SidebarTreeLeading expanded={treeExpanded} onToggle={toggleTree}>
              {leadingMark}
            </SidebarTreeLeading>
          ) : undefined
        }
        title={title}
        onRename={(name) => renameAgent(agent.id, name)}
        status={status}
        statusTitle={status === 'waiting' ? continuesAt(agent) : undefined}
        muted={agent.muted}
        badge={badge}
        extra={extra}
        collapsedBadge={
          showTree && !treeExpanded ? (
            <SidebarTreeCollapsedCount
              count={tree.totalCount}
              runningCount={tree.runningCount}
              waitingCount={tree.waitingCount}
              onExpand={() => setUserExpanded(true)}
            />
          ) : !showTree && tree.runningCount + tree.waitingCount > 0 ? (
            <span
              className={cn(
                'mr-1.5 shrink-0 text-2xs tabular-nums',
                tree.waitingCount > 0 ? 'font-semibold text-(--warn)' : 'text-(--fg-faint)',
              )}
              data-testid="sidebar-subagent-count"
            >
              {tree.runningCount + tree.waitingCount}
            </span>
          ) : undefined
        }
        actions={
          <PinActions
            pinned={pinned}
            onPin={(p) => pinRow({ agent, workspace }, p)}
            onArchive={() => archiveAgent(agent.id)}
          />
        }
        menu={
          <RowMenu
            agent={agent}
            onRename={() => openFrameDialog({ kind: 'rename-agent', id: agent.id, name: title })}
            pinned={pinned}
            onPin={(p) => pinRow({ agent, workspace }, p)}
            archive={<MenuRow icon={<Archive />} label={t('Archive')} onSelect={() => archiveAgent(agent.id)} />}
          />
        }
      />
      {showTree && treeExpanded && <SidebarWorkerTree parentId={agent.id} workers={workers} subagents={subs} />}
    </>
  )
})

const WorkspaceRow = memo(function WorkspaceRow({ workspace: w, badge }: { workspace: Workspace; badge?: number }) {
  const shown = useApp((s) => cachedWorkspaceShownAgent(w, s.agents))
  const status = useApp((s) => cachedWorkspaceStatus(w, s.agents))
  const workers = useApp(useShallow((s) => (shown ? supervisedWorkersOf(s.agents, shown.id) : NO_AGENTS)))
  const labelPalette = useApp(
    useShallow((s) => (w.labels?.length ? w.labels.map((l) => s.labelColors[l] ?? 'violet') : NO_COLORS)),
  )
  const display = useSettings((s) => s.orchestrationDisplay)
  const showCompleted = useSettings((s) => s.showCompletedSubtasks)
  const title = shown ? conversationTitle(shown) : w.name || w.branch || w.projectName || folderName(w.directory)
  const userExpanded = useOrchestration((s) => (shown ? (s.treeExpanded[shown.id] ?? null) : null))
  const setUserExpanded = (expanded: boolean | null) => {
    if (shown) setTreeExpanded(shown.id, expanded)
  }
  const openWorker = useOrchestration((s) => (shown && s.openWorker?.parentId === shown.id ? s.openWorker : null))
  const openSub = useConversation((s) => (shown && s.openSub?.parentId === shown.id ? s.openSub : null))
  const subs = useConversation((s) => (shown ? (s.subagents[shown.id] ?? NO_SUBS) : NO_SUBS))
  const isCurrentWorkspace = useApp((s) => s.view.kind === 'workspace' && s.view.workspaceId === w.id)
  const hasOpenChild = !!openWorker || !!openSub
  const selected = isCurrentWorkspace && !hasOpenChild
  const row = { agent: shown, workspace: w }
  const tree = useMemo(() => {
    if (!shown) return null
    const selectedChild: ChildRef | null = isCurrentWorkspace
      ? openSub
        ? { kind: 'native', parentId: shown.id, id: openSub.id }
        : openWorker
          ? { kind: 'worker', parentId: shown.id, id: openWorker.workerId }
          : null
      : null
    return selectSidebarTreeChildren(shown.id, shown, workers, subs, { showCompleted, selectedChild })
  }, [shown, workers, subs, showCompleted, isCurrentWorkspace, openSub, openWorker])
  const showTree = display === 'sidebar-tree' && !!shown && !!tree && tree.totalCount > 0
  const treeExpanded = userExpanded ?? (showCompleted ? true : (tree?.hasAttention ?? false))
  const toggleTree = () => setUserExpanded(!treeExpanded)
  const pinned = rowPinned(row)
  const archive = () => openFrameDialog({ kind: 'archive-workspace', id: w.id, name: w.name || title })
  const leadingMark = shown ? (
    <ProviderStack agent={shown} size={18} ringClass={selected ? 'ring-sidebar-accent' : 'ring-sidebar'} />
  ) : undefined
  return (
    <>
      <Row
        testId="workspace-row"
        selected={selected}
        activeChild={isCurrentWorkspace && hasOpenChild}
        onOpen={(e) => {
          if (e.metaKey && shown) return openInNewWindow(shown.id)
          closeWorkerView()
          openWorkspace(w.id)
        }}
        leading={showTree ? undefined : leadingMark}
        leadingAction={
          showTree && leadingMark ? (
            <SidebarTreeLeading expanded={treeExpanded} onToggle={toggleTree}>
              {leadingMark}
            </SidebarTreeLeading>
          ) : undefined
        }
        title={title}
        onRename={(name) => (shown ? renameAgent(shown.id, name) : renameWorkspace(w.id, name))}
        status={status}
        statusTitle={status === 'waiting' ? continuesAt(shown) : undefined}
        muted={shown?.muted}
        badge={badge}
        extra={
          w.labels?.length ? (
            <span className="flex gap-[3px]">
              {w.labels.map((l, idx) => (
                <span
                  key={l}
                  title={l}
                  className="size-1.5 rounded-full"
                  style={{ background: labelTone(labelPalette[idx] ?? 'violet') }}
                />
              ))}
            </span>
          ) : undefined
        }
        collapsedBadge={
          showTree && !treeExpanded && tree ? (
            <SidebarTreeCollapsedCount
              count={tree.totalCount}
              runningCount={tree.runningCount}
              waitingCount={tree.waitingCount}
              onExpand={() => setUserExpanded(true)}
            />
          ) : !showTree && tree && tree.runningCount + tree.waitingCount > 0 ? (
            <span
              className={cn(
                'mr-1.5 shrink-0 text-2xs tabular-nums',
                tree.waitingCount > 0 ? 'font-semibold text-(--warn)' : 'text-(--fg-faint)',
              )}
              data-testid="sidebar-subagent-count"
            >
              {tree.runningCount + tree.waitingCount}
            </span>
          ) : undefined
        }
        actions={<PinActions pinned={pinned} onPin={(p) => pinRow(row, p)} onArchive={archive} />}
        menu={
          <RowMenu
            agent={shown}
            onRename={() => {
              if (shown) openFrameDialog({ kind: 'rename-agent', id: shown.id, name: conversationTitle(shown) })
              else openFrameDialog({ kind: 'rename-workspace', id: w.id, name: w.name })
            }}
            pinned={pinned}
            onPin={(p) => pinRow(row, p)}
            workspaceId={w.id}
            archive={<MenuRow icon={<Archive />} danger label={t('Archive workspace')} onSelect={archive} />}
          />
        }
      />
      {showTree && shown && treeExpanded && (
        <SidebarWorkerTree parentId={shown.id} workers={workers} subagents={subs} />
      )}
    </>
  )
})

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
      {words && <p className="text-xs text-muted-foreground">{words}</p>}
      {failed && !remote && (
        <Button variant="secondary" size="sm" onClick={() => client.reconnect()}>
          <RotateCw />
          {t('Try again')}
        </Button>
      )}
    </div>
  )
}

function FootButton({
  icon,
  label,
  tip,
  on,
  onClick,
}: {
  icon: ReactNode
  label: string
  tip: string
  on?: boolean
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          onClick={onClick}
          className={cn(
            'flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-accent/60 active:opacity-70 [&>svg]:size-(--icon-md)',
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
  const skydiveOn = useSkydiveOn()
  const page = useApp((s) => (s.view.kind === 'page' ? s.view.page : undefined))
  const decisionsBadgeCount = useApp((s) => cachedAttentionSummary(s.agents).total)
  const hasUrgentDecision = useApp((s) => {
    const summary = cachedAttentionSummary(s.agents)
    return summary.decisions.length + summary.problems.length > 0
  })
  const pulls = usePageId(PULL_REQUESTS)
  const integrations = usePageId(INTEGRATIONS)
  const plugins = usePageId(PLUGINS)
  const elsewhere = !!page && [pulls, integrations, plugins].includes(page)
  const openIntegrations = integrations
    ? () => showPage(integrations)
    : plugins === 'plugins'
      ? () => showPage('plugins', { kind: 'integration' })
      : undefined
  return (
    <div
      className="mx-2 flex shrink-0 items-center gap-0.5 border-t border-sidebar-border/60 py-2"
      data-testid="sidebar-footer"
    >
      <FootButton
        icon={<Settings />}
        label={t('Settings')}
        tip={t('Settings  ⌘,')}
        on={page === 'settings'}
        onClick={() => showPage('settings')}
      />
      <FootButton
        icon={<Activity />}
        label={t('Usage')}
        tip={t('Usage')}
        on={page === 'usage'}
        onClick={() => showPage('usage')}
      />
      <FootButton
        icon={<Archive />}
        label={t('Archive')}
        tip={t('Archive')}
        on={page === 'history'}
        onClick={() => showPage('history')}
      />
      <FootButton
        icon={
          <span className="relative flex size-4 items-center justify-center">
            <Bell className="size-(--icon-md)" />
            {decisionsBadgeCount > 0 && (
              <span
                className={cn(
                  'absolute -top-1 -right-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-0.5 text-2xs leading-none font-semibold text-white',
                  hasUrgentDecision ? 'bg-(--dot-warn)' : 'bg-primary',
                )}
              >
                {decisionsBadgeCount > 9 ? '9+' : decisionsBadgeCount}
              </span>
            )}
          </span>
        }
        label={t('Needs you')}
        tip={t('Needs you  ⌘I')}
        on={page === 'decisions'}
        onClick={() => showPage('decisions')}
      />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={t('More')}
            className={cn(
              'flex size-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-sidebar-accent/60 data-[state=open]:bg-sidebar-accent',
              elsewhere && 'bg-sidebar-accent',
            )}
          >
            <Ellipsis className="size-(--icon-md)" />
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
      {skydiveOn && (
        <FootButton
          icon={<SkydiveMark />}
          label="OpenSkydive"
          tip={t('Talk to your Mac  ⌃⌥Space')}
          onClick={() => void openSkydive()}
        />
      )}
      <UpdateButton />
    </div>
  )
}

function useSkydiveOn(): boolean {
  const [on, setOn] = useState(false)
  useEffect(() => {
    const computer = window.aries?.computer
    if (window.aries?.platform !== 'darwin' || !computer?.skydiveStatus) return
    const set = (s: { enabled: boolean; installed: boolean }): void => setOn(s.enabled && s.installed)
    void computer.skydiveStatus().then(set)
    return computer.onSkydiveChanged?.(set)
  }, [])
  return on
}

async function openSkydive(): Promise<void> {
  const computer = window.aries?.computer
  const config = await computer?.skydiveConfig?.().catch(() => null)
  const p = config?.provider
  const ready =
    !config ||
    p === 'local' ||
    (p === 'codex' && config.codex !== false) ||
    (p === 'custom' && !!config.endpoints?.custom && !!config.models.custom) ||
    ((p === 'gemini' || p === 'openai') && !!config.keys[p])
  if (!ready) {
    showPage('settings', { tab: 'computer' })
    return
  }
  await computer?.skydive?.()
}

const SKYDIVE_STAR = Array.from({ length: 8 }, (_, i) => {
  const a = (((i * 3) % 8) * Math.PI) / 4 - Math.PI / 2
  return `${(12 + 10.5 * Math.cos(a)).toFixed(2)},${(12 + 10.5 * Math.sin(a)).toFixed(2)}`
}).join(' ')

function SkydiveMark() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.15} strokeLinejoin="miter">
      <polygon points={SKYDIVE_STAR} />
    </svg>
  )
}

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
          className="relative flex size-8 items-center justify-center rounded-lg hover:bg-sidebar-accent/60 active:opacity-70"
        >
          <CircleArrowUp className={cn('size-(--icon-md)', busy ? 'text-muted-foreground' : 'text-primary')} />
          {!busy && <span className="absolute top-[5px] right-[5px] size-1.5 rounded-full bg-[var(--dot-danger)]" />}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">{words}</TooltipContent>
    </Tooltip>
  )
}
