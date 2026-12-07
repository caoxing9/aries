// The projects and their workspaces as the sidebar lists them: the pinned first
// (workspaces and conversations pinned on their own), then each project,
// its workspaces newest first. A workspace with several conversations
// shows each as a row of its own; with one, its own row; the project's own
// folder with none in it, no row at all.

import { type Agent, folderName, isSupervisedWorker, type Project, type Workspace } from './model'

/** How many of a workspace's conversations show before "Show more". */
export const CONVERSATIONS_SHOWN = 8

/** What a row says of its conversation. */
export type RowStatus = 'idle' | 'running' | 'needs-you' | 'done' | 'failed'

/**
 * What a conversation asks of the user, as the sidebar marks it: an approval
 * or a question (needs you), a failure not yet seen, its work, a finished
 * turn not yet seen (done); nothing once seen.
 */
export function rowStatus(a: Agent, agents?: Record<string, Agent>): RowStatus {
  const unseen = a.requiresAttention
  let own: RowStatus
  if (a.pending.length || (unseen && a.attentionReason === 'needs_input')) own = 'needs-you'
  else if (unseen && (a.status === 'error' || a.attentionReason === 'error')) own = 'failed'
  else if (a.status === 'running' || a.status === 'initializing') own = 'running'
  else own = unseen ? 'done' : 'idle'
  if (!agents) return own
  const marks: RowStatus[] = [own]
  for (const child of Object.values(agents)) {
    if (child.archived || !isSupervisedWorker(child) || child.parentId !== a.id) continue
    if (child.pending.length) marks.push('needs-you')
    else if (child.status === 'running' || child.status === 'initializing') marks.push('running')
    else if (child.requiresAttention && child.status === 'error') marks.push('failed')
  }
  return mostUrgent(marks)
}

const RANK: Record<RowStatus, number> = { 'needs-you': 4, failed: 3, running: 2, done: 1, idle: 0 }

/** The one of several conversations' marks a workspace shows: what most wants the user. */
export function mostUrgent(marks: RowStatus[]): RowStatus {
  return marks.reduce<RowStatus>((best, m) => (RANK[m] > RANK[best] ? m : best), 'idle')
}

export const STATUS_LABEL: Record<RowStatus, string> = {
  idle: 'Idle',
  running: 'Running',
  'needs-you': 'Needs input',
  done: 'Done',
  failed: 'Failed',
}

/**
 * A conversation's name in its lists: named once, by what is first said in
 * it (its first line with words, without the attachments named in it and
 * runs of spaces), and kept; a name someone gave it holds for good.
 */
export function conversationTitle(a: Agent): string {
  if (a.named) return a.title
  const words = a.title.replace(/\[[^\]\n]+\.[A-Za-z0-9]+\]/g, ' ')
  const line = words
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l)
  if (!line) return a.title
  return [...line.split(/\s+/).join(' ')].slice(0, 120).join('')
}

/** A conversation of the lists: its own (not a supervised sub-agent's), not archived, not a schedule's hidden run. */
const listed = (a: Agent, hidden: Set<string>): boolean =>
  !a.archived && !isSupervisedWorker(a) && !(a.scheduled && a.workspaceId !== undefined && hidden.has(a.workspaceId))

/**
 * The workspaces that are a schedule's runs and stay out of the lists: every
 * one of their conversations was started by a schedule, and it is not the
 * one open. They are under the schedule's runs.
 */
export function hiddenRuns(agents: Agent[], open?: string): Set<string> {
  const runs = new Set<string>()
  const others = new Set<string>()
  for (const a of agents) {
    if (isSupervisedWorker(a) || !a.workspaceId) continue
    ;(a.scheduled ? runs : others).add(a.workspaceId)
  }
  for (const id of others) runs.delete(id)
  if (open) runs.delete(open)
  return runs
}

export interface Group {
  /** `undefined`: the pinned group. */
  project?: Project
  workspaces: Workspace[]
  /** The pinned group's conversations pinned on their own, newest first. */
  conversations: Agent[]
}

export const groupKey = (g: Group): string => g.project?.id ?? 'pinned'

export interface Lists {
  projects: Record<string, Project>
  workspaces: Record<string, Workspace>
  agents: Record<string, Agent>
  /** The projects' order, as dragged. */
  order: string[]
  /** The workspace open now. */
  open?: string
  /** How projects and workspaces are ordered: by last activity (the default) or by when they began. */
  sort?: SidebarSort
}

/** When a workspace began: its first conversation (its own, not a sub-agent's), else its activity. */
function workspaceCreatedAt(w: Workspace, agents: Agent[]): string {
  let first = ''
  for (const a of agents) {
    if (a.workspaceId === w.id && !a.parentId && a.createdAt && (!first || a.createdAt < first)) first = a.createdAt
  }
  return first || w.activityAt
}

/** The sidebar's groups: the pinned (when there are any), then each project with its own. */
export function groups({ projects, workspaces, agents, order, open, sort = 'updated' }: Lists): Group[] {
  const allAgents = Object.values(agents)
  const hidden = hiddenRuns(allAgents, open)
  const shown = Object.values(workspaces).filter((w) => !w.archiving && !hidden.has(w.id))
  // By creation a workspace keeps its place: activity does not move it, nor its project.
  const created = new Map(sort === 'created' ? shown.map((w) => [w.id, workspaceCreatedAt(w, allAgents)]) : [])
  const stamp = (w: Workspace) => created.get(w.id) ?? w.activityAt
  const newest = (a: Workspace, b: Workspace) => stamp(b).localeCompare(stamp(a))
  const list: Project[] = Object.values(projects)
  for (const w of shown) {
    if (!list.some((p) => p.id === w.projectId)) {
      list.push({
        id: w.projectId,
        name: w.projectName || folderName(w.projectRoot),
        rootPath: w.projectRoot,
        kind: '',
      })
    }
  }
  const latest = (p: Project) =>
    shown.filter((w) => w.projectId === p.id).reduce((max, w) => (stamp(w) > max ? stamp(w) : max), '')
  list.sort((a, b) => latest(b).localeCompare(latest(a)) || a.name.localeCompare(b.name))
  // The user's order, from dragging: projects it does not have yet come first, then the ordered ones.
  const place = (p: Project) => {
    const i = order.indexOf(p.id)
    return i < 0 ? -1 : i
  }
  list.sort((a, b) => place(a) - place(b))

  const out: Group[] = []
  const ids = new Set(shown.map((w) => w.id))
  const pinned = shown.filter((w) => w.pinned).sort(newest)
  const conversations = allAgents
    .filter((a) => a.pinned && listed(a, hidden) && !!a.workspaceId && ids.has(a.workspaceId))
    .sort(newestFirst(sort))
  if (pinned.length || conversations.length) out.push({ workspaces: pinned, conversations })
  for (const project of list) {
    const ws = shown.filter((w) => w.projectId === project.id && !w.pinned).sort(newest)
    out.push({ project, workspaces: ws, conversations: [] })
  }
  return out
}

/** A workspace's conversations as the list shows them, newest first. */
export function workspaceConversations(agents: Record<string, Agent>, workspaceId: string): Agent[] {
  const all = Object.values(agents)
  const hidden = hiddenRuns(all)
  return all
    .filter((a) => a.workspaceId === workspaceId && listed(a, hidden))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

/** How a workspace shows in its project: its conversations each a row, its own row, or nothing. */
export type Entry =
  | { kind: 'none' }
  | { kind: 'conversations'; agents: Agent[] }
  | { kind: 'workspace'; workspace: Workspace }

const sameDir = (a: string, b: string) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '')

export function workspaceEntry(
  w: Workspace,
  agents: Record<string, Agent>,
  open?: string,
  sort: SidebarSort = 'updated',
): Entry {
  // Its rows follow the Sort by choice, as the projects and workspaces around them do.
  const conversations = workspaceConversations(agents, w.id).sort(newestFirst(sort))
  // Those pinned on their own are under "Pinned"; a workspace whose conversations all are shows no row.
  if (conversations.length && conversations.every((a) => a.pinned)) return { kind: 'none' }
  const unpinned = conversations.filter((a) => !a.pinned)
  // The project's own folder with nothing in it says nothing its project's row does not.
  const bare = !w.pinned && sameDir(w.directory, w.projectRoot) && unpinned.length === 0 && open !== w.id
  if (bare) return { kind: 'none' }
  if (unpinned.length > 1) return { kind: 'conversations', agents: unpinned }
  return { kind: 'workspace', workspace: w }
}

/** A workspace row's name: its newest conversation's, else its own. */
export function workspaceTitle(w: Workspace, agents: Record<string, Agent>): string {
  const newest = workspaceShownAgent(w, agents)
  return newest ? conversationTitle(newest) : w.name || w.branch || w.projectName || folderName(w.directory)
}

/** What a row's pin changes: `[id, pinned]` for conversations and for workspaces. */
export interface PinChanges {
  agents: [string, boolean][]
  workspaces: [string, boolean][]
}

/**
 * A row pinned or unpinned. Pinning a row that shows a conversation pins
 * that conversation, not its workspace: a project's own folder is one
 * workspace for every conversation started in it, so pinning it pinned
 * every later one too. Only a workspace with no conversation is pinned as
 * a workspace. Unpinning takes away whichever pin put the row under
 * Pinned, its workspace's included.
 */
export function pinChanges(row: { agent?: Agent; workspace?: Workspace }, pinned: boolean): PinChanges {
  const { agent, workspace } = row
  if (pinned) {
    if (agent) return { agents: [[agent.id, true]], workspaces: [] }
    return { agents: [], workspaces: workspace ? [[workspace.id, true]] : [] }
  }
  return {
    agents: agent?.pinned ? [[agent.id, false]] : [],
    workspaces: workspace?.pinned ? [[workspace.id, false]] : [],
  }
}

/** Whether a row shows as pinned: its conversation is, or the workspace it is in. */
export const rowPinned = (row: { agent?: Agent; workspace?: Workspace }): boolean =>
  !!row.agent?.pinned || !!row.workspace?.pinned

/** The newest conversation a workspace row names (a rename names it). */
export function workspaceShownAgent(w: Workspace, agents: Record<string, Agent>): Agent | undefined {
  // Not one pinned on its own while there are others: that one has its row under Pinned.
  const all = workspaceConversations(agents, w.id)
  const unpinned = all.filter((a) => !a.pinned)
  return (unpinned.length ? unpinned : all).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
}

/** A workspace row's mark: its conversations' most urgent (including supervised workers). */
export function workspaceStatus(w: Workspace, agents: Record<string, Agent>): RowStatus {
  return mostUrgent(workspaceConversations(agents, w.id).map((a) => rowStatus(a, agents)))
}

/** What a row of the sidebar opens. */
export type SidebarEntry = { kind: 'conversation'; agentId: string } | { kind: 'workspace'; workspaceId: string }

/** A group's rows that open something, top to bottom. */
function groupEntries(g: Group, lists: Lists): SidebarEntry[] {
  const out: SidebarEntry[] = []
  if (!g.project) out.push(...g.conversations.map((a): SidebarEntry => ({ kind: 'conversation', agentId: a.id })))
  for (const w of g.workspaces) {
    const entry = workspaceEntry(w, lists.agents, lists.open, lists.sort)
    if (entry.kind === 'conversations') {
      out.push(
        ...entry.agents
          .slice(0, CONVERSATIONS_SHOWN)
          .map((a): SidebarEntry => ({ kind: 'conversation', agentId: a.id })),
      )
    } else if (entry.kind === 'workspace') out.push({ kind: 'workspace', workspaceId: w.id })
  }
  return out
}

/** The rows that open a conversation, top to bottom, folded ones left out: what ⌘1–⌘9 open. */
export function sidebarEntries(lists: Lists, collapsed: string[]): SidebarEntry[] {
  return groups(lists)
    .filter((g) => !collapsed.includes(groupKey(g)))
    .flatMap((g) => groupEntries(g, lists))
}

/** The label colours, light and dark. */
export const LABEL_COLORS = [
  'violet',
  'sky',
  'emerald',
  'orange',
  'pink',
  'indigo',
  'teal',
  'red',
  'amber',
  'slate',
] as const

// ---------------------------------------------------------------------------
// Organizing the sidebar, as Claude's: by project (the default), by agent,
// or in one list; sorted by last activity or by creation; one agent's
// conversations only.

export type SidebarMode = 'project' | 'agent' | 'list'
export type SidebarSort = 'updated' | 'created'

export interface Organize {
  mode: SidebarMode
  sort: SidebarSort
  /** `all`, or one provider's conversations only. */
  agent: string
}

export const DEFAULT_ORGANIZE: Organize = { mode: 'project', sort: 'updated', agent: 'all' }

/** When a conversation last had something happen, or when it began. */
export const sortStamp = (a: Agent, sort: SidebarSort): string =>
  sort === 'created' ? a.createdAt : a.lastUserMessageAt > a.updatedAt ? a.lastUserMessageAt : a.updatedAt

const newestFirst = (sort: SidebarSort) => (a: Agent, b: Agent) => sortStamp(b, sort).localeCompare(sortStamp(a, sort))

/** Of the chosen agent. */
export const ofAgent = (a: Agent, agent: string): boolean => agent === 'all' || a.provider === agent

/** The conversations the lists show at all, each on its own. */
export function shownConversations(lists: Lists, organize: Organize): Agent[] {
  const all = Object.values(lists.agents)
  const hidden = hiddenRuns(all, lists.open)
  const ids = new Set(
    Object.values(lists.workspaces)
      .filter((w) => !w.archiving && !hidden.has(w.id))
      .map((w) => w.id),
  )
  return all.filter((a) => listed(a, hidden) && !!a.workspaceId && ids.has(a.workspaceId) && ofAgent(a, organize.agent))
}

export interface ConversationGroup {
  /** What folds it: `agent:<id>`, `recents`, `pinned`. */
  key: string
  title: string
  agents: Agent[]
}

/** By agent or in one list: the conversations not pinned. */
export function conversationGroups(
  lists: Lists,
  organize: Organize,
  providerLabel: (id: string) => string,
): ConversationGroup[] {
  const rest = shownConversations(lists, organize)
    .filter((a) => !a.pinned)
    .sort(newestFirst(organize.sort))
  if (organize.mode === 'list') return [{ key: 'recents', title: 'Recents', agents: rest }]
  const byAgent = new Map<string, Agent[]>()
  for (const a of rest) byAgent.set(a.provider, [...(byAgent.get(a.provider) ?? []), a])
  return [...byAgent.entries()]
    .map(([id, agents]) => ({ key: `agent:${id}`, title: providerLabel(id), agents }))
    .sort((a, b) => sortStamp(b.agents[0], organize.sort).localeCompare(sortStamp(a.agents[0], organize.sort)))
}

/** The conversations pinned on their own, by agent and in one list (by project, `groups` has them). */
export function pinnedConversations(lists: Lists, organize: Organize): Agent[] {
  return shownConversations(lists, organize)
    .filter((a) => a.pinned)
    .sort(newestFirst(organize.sort))
}

/**
 * By project: the lists without the conversations the agent filter takes
 * away (a workspace left with none of its own goes too).
 */
export function projectLists(lists: Lists, organize: Organize): Lists {
  if (organize.agent === 'all') return { ...lists, sort: organize.sort }
  const agents = Object.fromEntries(Object.entries(lists.agents).filter(([, a]) => ofAgent(a, organize.agent)))
  const keep = new Set(Object.values(agents).map((a) => a.workspaceId))
  const workspaces = Object.fromEntries(
    Object.entries(lists.workspaces).filter(
      ([id, w]) =>
        keep.has(id) ||
        (organize.agent === 'all' && !Object.values(lists.agents).some((a) => a.workspaceId === id)) ||
        w.pinned,
    ),
  )
  return { ...lists, agents, workspaces, sort: organize.sort }
}

/** ⌘1–⌘9's rows as the sidebar is organized: Pinned, then the rest. */
export function organizedEntries(
  lists: Lists,
  collapsed: string[],
  organize: Organize,
  providerLabel: (id: string) => string,
): SidebarEntry[] {
  const conversation = (a: Agent): SidebarEntry => ({ kind: 'conversation', agentId: a.id })
  if (organize.mode === 'project') {
    const shown = projectLists(lists, organize)
    const all = groups(shown).filter((g) => !collapsed.includes(groupKey(g)))
    const pinned = all.filter((g) => !g.project).flatMap((g) => groupEntries(g, shown))
    const projects = all.filter((g) => g.project).flatMap((g) => groupEntries(g, shown))
    return [...pinned, ...projects]
  }
  const pinned = collapsed.includes('pinned') ? [] : pinnedConversations(lists, organize).map(conversation)
  const rest = conversationGroups(lists, organize, providerLabel)
    .filter((g) => !collapsed.includes(g.key))
    .flatMap((g) => g.agents.map(conversation))
  return [...pinned, ...rest]
}
