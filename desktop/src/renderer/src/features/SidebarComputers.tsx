// The sidebar with other computers paired: each computer's lists under its
// name (`hosts/others.ts` keeps those of the ones not in use), or, in one
// list, every computer's conversations by when they last moved.

import { Archive, ChevronDown, Folder, FolderOpen, Laptop, Monitor, Pin, PinOff } from 'lucide-react'
import { memo, type ReactNode, useMemo, useState, useSyncExternalStore } from 'react'
import { useStore } from 'zustand'
import type { Session, SessionState } from '@aries/core/session'
import { type Listed, listsOf } from '@aries/core/sessions'
import { type Agent, folderName, type Workspace } from '@aries/core/model'
import {
  CONVERSATIONS_SHOWN,
  conversationGroups,
  conversationTitle,
  type Group,
  groups as groupsOf,
  type Lists,
  pinChanges,
  pinnedConversations,
  projectLists,
  rowPinned,
  rowStatus,
  shownConversations,
  sortStamp,
  workspaceEntry,
  workspaceShownAgent,
  workspaceStatus,
} from '@aries/core/sidebar'
import { Spinner } from '@/components/ui/spinner'
import { t, tf } from '@/i18n'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { toggleCollapsed, useLayout } from '@/store/layout'
import { type Computer, computerKey, computersOf, lastSpace, openOn, useOthers } from './hosts/others'
import { useHosts } from './hosts/store'
import { closeWorkerView, ProviderStack } from './orchestration'
import { continuesAt, ConversationRow, MenuRow, MuteRow, Row, RowButton, SectionHeading } from './Sidebar'

/** The computers listed; one or none, the sidebar is as it was with this Mac alone. */
export function useComputers(): Computer[] {
  const state = useHosts((s) => s.state)
  return useMemo(() => computersOf(state, lastSpace(state)), [state])
}

const useSession = (c: Computer): Session | undefined => useOthers((s) => s.sessions[computerKey(c.id)])

const nameOf = (c: Computer): string => c.name ?? t('This Mac')

// ---------------------------------------------------------------------------
// A computer's name, over its lists

/** How it is reached now: nothing while it is there, else the loader or a dot. */
function Reach({ conn }: { conn: SessionState['conn'] }) {
  if (conn.status === 'open') return null
  // Tried again after failing, it is still away: a loader each time would never rest.
  const away = conn.status === 'closed' || !!conn.error
  return away ? (
    <span
      className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground"
      title={conn.error}
      data-testid="computer-offline"
    >
      <span className="size-1.5 rounded-full bg-[var(--dot-danger)]" />
      {t('Offline')}
    </span>
  ) : (
    <Spinner className="size-3 shrink-0" />
  )
}

const OtherReach = ({ session }: { session: Session }) => <Reach conn={useStore(session.store, (s) => s.conn)} />

function OwnReach() {
  return <Reach conn={useApp((s) => s.conn)} />
}

export function ComputerSection({ computer, children }: { computer: Computer; children: ReactNode }) {
  const key = `computer:${computerKey(computer.id)}`
  const folded = useLayout((l) => l.collapsed.includes(key))
  const session = useSession(computer)
  const name = nameOf(computer)
  return (
    <section className="mb-2" data-testid="computer-section" data-computer={computerKey(computer.id)}>
      <button
        type="button"
        aria-label={name}
        aria-expanded={!folded}
        onClick={() => toggleCollapsed(key)}
        className="group/computer mx-2 mb-0.5 flex h-8 w-[calc(100%-1rem)] items-center gap-2 rounded-lg px-2 text-left outline-none hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        {computer.local ? (
          <Laptop className="size-[15px] shrink-0 text-muted-foreground" />
        ) : (
          <Monitor className="size-[15px] shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 truncate text-[13px] font-semibold">{name}</span>
        <ChevronDown
          className={cn(
            'size-[13px] shrink-0 text-muted-foreground transition-[opacity,transform]',
            folded
              ? '-rotate-90'
              : 'opacity-0 group-hover/computer:opacity-100 group-focus-visible/computer:opacity-100',
          )}
        />
        <span className="flex-1" />
        {computer.current ? <OwnReach /> : session && <OtherReach session={session} />}
      </button>
      {!folded && children}
    </section>
  )
}

// ---------------------------------------------------------------------------
// The lists of a computer not in use

/** What the sidebar's lists are made from, of one computer not in use. */
function useOtherLists(session: Session): Lists {
  const projects = useStore(session.store, (s) => s.projects)
  const workspaces = useStore(session.store, (s) => s.workspaces)
  const agents = useStore(session.store, (s) => s.agents)
  const order = useLayout((l) => l.projectOrder)
  return useMemo(() => ({ projects, workspaces, agents, order }), [projects, workspaces, agents, order])
}

export function OtherLists({ computer }: { computer: Computer }) {
  const session = useSession(computer)
  return session ? <ListsOf computer={computer} session={session} /> : null
}

function ListsOf({ computer, session }: { computer: Computer; session: Session }) {
  const all = useOtherLists(session)
  const organize = useLayout((l) => l.organize)
  const collapsed = useLayout((l) => l.collapsed)
  const providers = useStore(session.store, (s) => s.providers)
  const grouping = useStore(session.store, (s) => s.sidebarGroups)
  const loaded = useStore(session.store, (s) => s.loaded)
  const shown = useMemo(() => {
    if (organize.mode === 'project') {
      const lists = projectLists(all, organize)
      // A project with nothing in it is not listed: a new conversation is started on the computer in use.
      const groups = groupsOf(lists).filter(
        (g) => !g.project || g.workspaces.some((w) => workspaceEntry(w, lists.agents).kind !== 'none'),
      )
      return { lists, groups, sections: [] }
    }
    const label = (id: string) => providers.find((p) => p.id === id)?.label ?? id
    const pinned = pinnedConversations(all, organize)
    const sections = [
      ...(pinned.length ? [{ key: 'pinned', title: 'Pinned', agents: pinned }] : []),
      ...conversationGroups(all, organize, label, grouping).filter((g) => g.agents.length),
    ]
    return { lists: all, groups: [], sections }
  }, [all, organize, providers, grouping])

  if (!shown.groups.length && !shown.sections.length)
    return loaded ? <p className="px-4 py-1 text-[12px] text-muted-foreground">{t('No conversations yet')}</p> : null
  const row = (a: Agent) => <OtherRow key={a.id} computer={computer} session={session} agent={a} />
  return (
    <>
      {shown.groups.map((g) => (
        <OtherGroup
          key={g.project?.id ?? 'pinned'}
          group={g}
          lists={shown.lists}
          folded={collapsed.includes(g.project?.id ?? 'pinned')}
          computer={computer}
          session={session}
        />
      ))}
      {shown.sections.map((g) => (
        <div key={g.key} className="mb-3">
          <SectionHeading
            title={'group' in g && g.group ? g.group.name : t(g.title)}
            count={g.agents.length}
            folded={collapsed.includes(g.key)}
            onToggle={() => toggleCollapsed(g.key)}
          />
          {!collapsed.includes(g.key) && g.agents.map(row)}
        </div>
      ))}
    </>
  )
}

/** Its pinned, or one of its projects with what is in it. */
function OtherGroup({
  group,
  lists,
  folded,
  computer,
  session,
}: {
  group: Group
  lists: Lists
  folded: boolean
  computer: Computer
  session: Session
}) {
  const project = group.project
  const rows = !folded && (
    <>
      {group.conversations.map((a) => (
        <OtherRow key={a.id} computer={computer} session={session} agent={a} />
      ))}
      {group.workspaces.map((w) => (
        <OtherWorkspace key={w.id} workspace={w} lists={lists} computer={computer} session={session} />
      ))}
    </>
  )
  if (!project)
    return (
      <div className="mb-3">
        <SectionHeading
          title={t('Pinned')}
          count={group.conversations.length + group.workspaces.length}
          folded={folded}
          onToggle={() => toggleCollapsed('pinned')}
        />
        {rows}
      </div>
    )
  const Icon = folded ? Folder : FolderOpen
  return (
    <div>
      <button
        type="button"
        aria-label={project.name}
        aria-expanded={!folded}
        title={project.rootPath}
        onClick={() => toggleCollapsed(project.id)}
        className="mx-2 mb-0.5 flex h-8 w-[calc(100%-1rem)] items-center gap-2 rounded-lg px-2 text-left text-muted-foreground transition-colors outline-none hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <Icon className="size-[15px] shrink-0 opacity-75" />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{project.name}</span>
      </button>
      {!folded && <div className="ml-[16px]">{rows}</div>}
    </div>
  )
}

function OtherWorkspace({
  workspace,
  lists,
  computer,
  session,
}: {
  workspace: Workspace
  lists: Lists
  computer: Computer
  session: Session
}) {
  const [limit, setLimit] = useState(CONVERSATIONS_SHOWN)
  const entry = workspaceEntry(workspace, lists.agents, undefined, lists.sort)
  if (entry.kind === 'none') return null
  if (entry.kind === 'workspace')
    return (
      <OtherRow
        computer={computer}
        session={session}
        agent={workspaceShownAgent(workspace, lists.agents)}
        workspace={workspace}
      />
    )
  const more = entry.agents.length - limit
  return (
    <>
      {entry.agents.slice(0, limit).map((a) => (
        <OtherRow key={a.id} computer={computer} session={session} agent={a} />
      ))}
      {more > 0 && (
        <button
          type="button"
          onClick={() => setLimit((l) => l + 20)}
          className="mx-2 mb-0.5 flex h-8 w-[calc(100%-1rem)] items-center rounded-lg pl-2 text-[12px] text-muted-foreground hover:bg-sidebar-accent/60"
        >
          {tf('Show {} more', more)}
        </button>
      )}
    </>
  )
}

/** A conversation (or a workspace with none) of a computer not in use: pressed, that computer is switched to and it opens. */
const OtherRow = memo(function OtherRow({
  computer,
  session,
  agent,
  workspace,
  extra,
}: {
  computer: Computer
  session: Session
  agent?: Agent
  /** The workspace whose row it is. */
  workspace?: Workspace
  extra?: ReactNode
}) {
  const status = useStore(session.store, (s) =>
    workspace ? workspaceStatus(workspace, s.agents) : agent ? rowStatus(agent, s.agents) : 'idle',
  )
  const reached = useStore(session.store, (s) => s.conn.status === 'open')
  const workspaceId = workspace?.id ?? agent?.workspaceId
  if (!workspaceId) return null
  const title = agent
    ? conversationTitle(agent)
    : workspace!.name || workspace!.branch || workspace!.projectName || folderName(workspace!.directory)
  const pinned = rowPinned({ agent, workspace })
  const pin = () => {
    const changes = pinChanges({ agent, workspace }, !pinned)
    for (const [id, p] of changes.agents) session.pinAgent(id, p)
    for (const [id, p] of changes.workspaces) session.pinWorkspace(id, p)
  }
  const archive = agent && (() => void session.archiveAgent(agent.id))
  const open = () => {
    closeWorkerView()
    openOn(computer.id, workspaceId, agent)
  }
  const pinLabel = pinned ? t('Unpin') : t('Pin')
  const PinIcon = pinned ? PinOff : Pin
  return (
    <Row
      testId="other-row"
      selected={false}
      onOpen={open}
      leading={agent && <ProviderStack agent={agent} size={18} ringClass="ring-sidebar" />}
      title={title}
      status={status}
      statusTitle={status === 'waiting' ? continuesAt(agent) : undefined}
      muted={agent?.muted}
      extra={extra}
      actions={
        reached && (
          <>
            <RowButton icon={<PinIcon />} label={pinLabel} onClick={pin} />
            {archive && <RowButton icon={<Archive />} label={t('Archive')} onClick={archive} />}
          </>
        )
      }
      menu={
        <>
          <MenuRow
            icon={computer.local ? <Laptop /> : <Monitor />}
            label={tf('Open on {}', nameOf(computer))}
            onSelect={open}
          />
          {reached && <MenuRow icon={<PinIcon />} label={pinLabel} onSelect={pin} />}
          {reached && agent && <MuteRow muted={!!agent.muted} onMute={(m) => session.muteAgent(agent.id, m)} />}
          {reached && archive && <MenuRow icon={<Archive />} label={t('Archive')} onSelect={archive} />}
        </>
      }
    />
  )
})

// ---------------------------------------------------------------------------
// In one list

interface Placed {
  agent: Agent
  computer: Computer
  session?: Session
}

/** Every computer's conversations in one list, the last to move first; another computer's say which it is on. */
export function RecentsOfAll({ computers, heading }: { computers: Computer[]; heading: ReactNode }) {
  const organize = useLayout((l) => l.organize)
  const pinnedFolded = useLayout((l) => l.collapsed.includes('pinned'))
  const projects = useApp((s) => s.projects)
  const workspaces = useApp((s) => s.workspaces)
  const agents = useApp((s) => s.agents)
  const open = useApp((s) => (s.view.kind === 'workspace' ? s.view.workspaceId : undefined))
  const others = useOthersLists()
  const { pinned, rest } = useMemo(() => {
    const all = computers.flatMap((computer): Placed[] => {
      const other = computer.current ? undefined : others[computerKey(computer.id)]
      if (!computer.current && !other) return []
      const lists: Lists = other ? { ...other.lists, order: [] } : { projects, workspaces, agents, order: [], open }
      return shownConversations(lists, organize).map((agent) => ({ agent, computer, session: other?.session }))
    })
    all.sort((a, b) => sortStamp(b.agent, organize.sort).localeCompare(sortStamp(a.agent, organize.sort)))
    return { pinned: all.filter((p) => p.agent.pinned), rest: all.filter((p) => !p.agent.pinned) }
  }, [computers, others, projects, workspaces, agents, open, organize])
  const row = ({ agent, computer, session }: Placed) => {
    const extra = computer.local ? undefined : (
      <span
        className="mr-1.5 ml-1 max-w-[72px] shrink-0 truncate text-[11px] text-muted-foreground"
        title={nameOf(computer)}
      >
        {nameOf(computer)}
      </span>
    )
    const key = `${computerKey(computer.id)}/${agent.id}`
    return session ? (
      <OtherRow key={key} computer={computer} session={session} agent={agent} extra={extra} />
    ) : (
      <ConversationRow key={key} agent={agent} extra={extra} />
    )
  }
  return (
    <>
      {pinned.length > 0 && (
        <div className="mb-3">
          <SectionHeading
            title={t('Pinned')}
            count={pinned.length}
            folded={pinnedFolded}
            onToggle={() => toggleCollapsed('pinned')}
          />
          {!pinnedFolded && pinned.map(row)}
        </div>
      )}
      {heading}
      <div data-testid="conversation-list">{rest.map(row)}</div>
    </>
  )
}

/** The lists of every computer not in use, as they change. */
function useOthersLists(): Record<string, Listed> {
  const sessions = useOthers((s) => s.sessions)
  const read = useMemo(() => listsOf(sessions), [sessions])
  return useSyncExternalStore(read.subscribe, read.get)
}
