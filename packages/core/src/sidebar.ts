// The projects and their workspaces as the sidebar lists them: the pinned first
// (workspaces and conversations pinned on their own), then each project,
// its workspaces newest first. A workspace with several conversations
// shows each as a row of its own; with one, its own row; the project's own
// folder with none in it, no row at all.

import { type Agent, folderName, isSupervisedWorker, type Project, type Workspace } from './model'

/** How many of a workspace's conversations show before "Show more". */
export const CONVERSATIONS_SHOWN = 8

/** What a row says of its conversation; `waiting`: stopped by the usage limit, it goes on by itself once that lifts (`Agent.continueAt`). */
export type RowStatus = 'idle' | 'running' | 'needs-you' | 'waiting' | 'done' | 'failed'

interface SidebarIndex {
  all: Agent[]
  hiddenDefault: Set<string>
  byWorkspaceAll: Map<string, Agent[]>
  byWorkspaceDefault: Map<string, Agent[]>
  supervisedByParent: Map<string, Agent[]>
  firstCreatedByWorkspace: Map<string, string>
  rowStatusCache: Map<string, RowStatus>
}

const sidebarIndexCache = new WeakMap<Record<string, Agent>, SidebarIndex>()

function getSidebarIndex(agents: Record<string, Agent>): SidebarIndex {
  let idx = sidebarIndexCache.get(agents)
  if (idx) return idx
  const all = Object.values(agents)
  const hiddenDefault = hiddenRuns(all)
  const byWorkspaceAll = new Map<string, Agent[]>()
  const byWorkspaceDefault = new Map<string, Agent[]>()
  const supervisedByParent = new Map<string, Agent[]>()
  const firstCreatedByWorkspace = new Map<string, string>()

  for (const a of all) {
    if (a.workspaceId && !a.parentId && a.createdAt) {
      const prev = firstCreatedByWorkspace.get(a.workspaceId)
      if (!prev || a.createdAt < prev) firstCreatedByWorkspace.set(a.workspaceId, a.createdAt)
    }
    if (a.archived) continue
    if (isSupervisedWorker(a)) {
      const pid = a.parentId
      if (pid) {
        let kids = supervisedByParent.get(pid)
        if (!kids) {
          kids = []
          supervisedByParent.set(pid, kids)
        }
        kids.push(a)
      }
      continue
    }
    if (a.workspaceId) {
      let wsAll = byWorkspaceAll.get(a.workspaceId)
      if (!wsAll) {
        wsAll = []
        byWorkspaceAll.set(a.workspaceId, wsAll)
      }
      wsAll.push(a)
      if (!a.scheduled || !hiddenDefault.has(a.workspaceId)) {
        let wsDef = byWorkspaceDefault.get(a.workspaceId)
        if (!wsDef) {
          wsDef = []
          byWorkspaceDefault.set(a.workspaceId, wsDef)
        }
        wsDef.push(a)
      }
    }
  }
  for (const list of byWorkspaceAll.values()) {
    if (list.length > 1) list.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }
  for (const list of byWorkspaceDefault.values()) {
    if (list.length > 1) list.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }
  idx = {
    all,
    hiddenDefault,
    byWorkspaceAll,
    byWorkspaceDefault,
    supervisedByParent,
    firstCreatedByWorkspace,
    rowStatusCache: new Map(),
  }
  sidebarIndexCache.set(agents, idx)
  return idx
}

/**
 * What a conversation asks of the user, as the sidebar marks it: an approval
 * or a question (needs you), the usage limit it waits out (seen or not: it
 * is not over), a failure not yet seen, its work, a finished turn not yet
 * seen (done); nothing once seen.
 */
export function rowStatus(a: Agent, agents?: Record<string, Agent>): RowStatus {
  const unseen = a.requiresAttention
  let own: RowStatus
  if (a.pending.length || (unseen && a.attentionReason === 'needs_input')) own = 'needs-you'
  else if (a.continueAt) own = 'waiting'
  else if (unseen && (a.status === 'error' || a.attentionReason === 'error')) own = 'failed'
  else if (a.status === 'running' || a.status === 'initializing') own = 'running'
  else own = unseen ? 'done' : 'idle'
  if (!agents) return own
  const idx = getSidebarIndex(agents)
  const hit = idx.rowStatusCache.get(a.id)
  if (hit !== undefined && agents[a.id] === a) return hit
  let best = own
  const direct = idx.supervisedByParent.get(a.id)
  if (direct) {
    // Recursively roll up active/waiting status from all supervised descendants (cycle-safe).
    const visited = new Set<string>([a.id])
    const stack = direct.slice()
    while (stack.length > 0 && best !== 'needs-you') {
      const child = stack.pop()!
      if (visited.has(child.id)) continue
      visited.add(child.id)
      let mark: RowStatus = 'idle'
      if (child.pending.length) mark = 'needs-you'
      else if (child.status === 'running' || child.status === 'initializing') mark = 'running'
      else if (child.requiresAttention && child.status === 'error') mark = 'failed'
      if (RANK[mark] > RANK[best]) best = mark
      const grandkids = idx.supervisedByParent.get(child.id)
      if (grandkids) for (const gk of grandkids) stack.push(gk)
    }
  }
  if (agents[a.id] === a) idx.rowStatusCache.set(a.id, best)
  return best
}

const RANK: Record<RowStatus, number> = { 'needs-you': 5, failed: 4, running: 3, waiting: 2, done: 1, idle: 0 }

/** The one of several conversations' marks a workspace shows: what most wants the user. */
export function mostUrgent(marks: RowStatus[]): RowStatus {
  return marks.reduce<RowStatus>((best, m) => (RANK[m] > RANK[best] ? m : best), 'idle')
}

export const STATUS_LABEL: Record<RowStatus, string> = {
  idle: 'Idle',
  running: 'Running',
  'needs-you': 'Needs input',
  waiting: 'Waiting for the usage limit to lift',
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

function hiddenFor(idx: SidebarIndex, open?: string): Set<string> {
  if (!open || !idx.hiddenDefault.has(open)) return idx.hiddenDefault
  const next = new Set(idx.hiddenDefault)
  next.delete(open)
  return next
}

/** The sidebar's groups: the pinned (when there are any), then each project with its own. */
export function groups({ projects, workspaces, agents, order, open, sort = 'updated' }: Lists): Group[] {
  const idx = getSidebarIndex(agents)
  const allAgents = idx.all
  const hidden = hiddenFor(idx, open)
  const shown = Object.values(workspaces).filter((w) => !w.archiving && !hidden.has(w.id))
  // By creation a workspace keeps its place: activity does not move it, nor its project.
  const stamp =
    sort === 'created'
      ? (w: Workspace) => idx.firstCreatedByWorkspace.get(w.id) ?? w.activityAt
      : (w: Workspace) => w.activityAt
  const newest = (a: Workspace, b: Workspace) => stamp(b).localeCompare(stamp(a))

  const list: Project[] = Object.values(projects)
  const seenProjects = new Set(list.map((p) => p.id))
  const byProject = new Map<string, Workspace[]>()
  const latestByProject = new Map<string, string>()
  const ids = new Set<string>()
  const pinned: Workspace[] = []

  for (const w of shown) {
    ids.add(w.id)
    if (!seenProjects.has(w.projectId)) {
      seenProjects.add(w.projectId)
      list.push({
        id: w.projectId,
        name: w.projectName || folderName(w.projectRoot),
        rootPath: w.projectRoot,
        kind: '',
      })
    }
    const s = stamp(w)
    const prev = latestByProject.get(w.projectId)
    if (prev === undefined || s > prev) latestByProject.set(w.projectId, s)
    if (w.pinned) {
      pinned.push(w)
    } else {
      let arr = byProject.get(w.projectId)
      if (!arr) {
        arr = []
        byProject.set(w.projectId, arr)
      }
      arr.push(w)
    }
  }

  const orderRank = new Map<string, number>()
  for (let i = 0; i < order.length; i++) {
    if (!orderRank.has(order[i])) orderRank.set(order[i], i)
  }
  const place = (p: Project) => orderRank.get(p.id) ?? -1
  list.sort(
    (a, b) =>
      place(a) - place(b) ||
      (latestByProject.get(b.id) ?? '').localeCompare(latestByProject.get(a.id) ?? '') ||
      a.name.localeCompare(b.name),
  )

  const out: Group[] = []
  pinned.sort(newest)
  const conversations = allAgents
    .filter((a) => a.pinned && listed(a, hidden) && !!a.workspaceId && ids.has(a.workspaceId))
    .sort(newestFirst(sort))
  if (pinned.length || conversations.length) out.push({ workspaces: pinned, conversations })
  for (const project of list) {
    const ws = byProject.get(project.id) ?? []
    if (ws.length > 1) ws.sort(newest)
    out.push({ project, workspaces: ws, conversations: [] })
  }
  return out
}

/** A workspace's conversations as the list shows them, newest first. */
export function workspaceConversations(agents: Record<string, Agent>, workspaceId: string, open?: string): Agent[] {
  const idx = getSidebarIndex(agents)
  const list = open === workspaceId ? idx.byWorkspaceAll.get(workspaceId) : idx.byWorkspaceDefault.get(workspaceId)
  return list ? list.slice() : []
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
  const conversations = workspaceConversations(agents, w.id, open)
  if (sort !== 'created' && conversations.length > 1) conversations.sort(newestFirst(sort))
  // Those pinned on their own are under "Pinned"; a workspace whose conversations all are shows no row.
  if (conversations.length && conversations.every((a) => a.pinned)) return { kind: 'none' }
  const unpinned = conversations.filter((a) => !a.pinned)
  // The project's own folder with nothing in it says nothing its project's row does not.
  const bare = !w.pinned && sameDir(w.directory, w.projectRoot) && unpinned.length === 0 && open !== w.id
  if (bare) return { kind: 'none' }
  if (unpinned.length > 1) return { kind: 'conversations', agents: unpinned }
  return { kind: 'workspace', workspace: w }
}

/**
 * The conversation a workspace goes by: the one its row shows, else, for an
 * automation's run (kept off the lists), its newest. Only a workspace with no
 * conversation at all goes by its own name, which for a worktree is the
 * `aries/<id>` branch it was made on.
 */
export function workspaceNamedBy(w: Workspace, agents: Record<string, Agent>): Agent | undefined {
  return workspaceShownAgent(w, agents) ?? workspaceConversations(agents, w.id, w.id)[0]
}

/** A workspace row's name: its conversation's, else its own. */
export function workspaceTitle(w: Workspace, agents: Record<string, Agent>): string {
  const newest = workspaceNamedBy(w, agents)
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
// conversations only. Or by the user's own groups (a customer, a matter):
// made by hand, a conversation put in one wherever its folder is.

export type SidebarMode = 'project' | 'agent' | 'list' | 'group'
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
  const idx = getSidebarIndex(lists.agents)
  const hidden = hiddenFor(idx, lists.open)
  const out: Agent[] = []
  for (const w of Object.values(lists.workspaces)) {
    if (w.archiving || hidden.has(w.id)) continue
    const wsAgents = (lists.open === w.id ? idx.byWorkspaceAll : idx.byWorkspaceDefault).get(w.id)
    if (!wsAgents) continue
    for (const a of wsAgents) {
      if (ofAgent(a, organize.agent)) out.push(a)
    }
  }
  return out
}

export interface ConversationGroup {
  /** What folds it: `agent:<id>`, `group:<id>`, `ungrouped`, `recents`, `pinned`. */
  key: string
  title: string
  agents: Agent[]
  /** A group of the user's: its own (renamed, removed). */
  group?: UserGroup
}

/** A group the user made (the service keeps them, in their order); a conversation is in one by its `group`. */
export interface UserGroup {
  id: string
  name: string
}

/** The sidebar's groups as the service tells them. */
export const userGroupsOf = (p: Record<string, unknown>): UserGroup[] =>
  (Array.isArray(p.groups) ? (p.groups as Record<string, unknown>[]) : [])
    .filter((g) => typeof g.id === 'string' && typeof g.name === 'string')
    .map((g) => ({ id: g.id as string, name: g.name as string }))

/** What folds a group of the user's. */
export const userGroupKey = (id: string): string => `group:${id}`

/** The group a conversation is in, if it still is. */
export function groupOf(groups: UserGroup[], agent: Agent): UserGroup | undefined {
  return agent.group ? groups.find((g) => g.id === agent.group) : undefined
}

/**
 * By the user's groups: each of them in their order (an empty one too, to
 * put conversations in), then those in none under "Ungrouped".
 */
function userGroups(rest: Agent[], groups: UserGroup[]): ConversationGroup[] {
  const by = new Map<string, Agent[]>(groups.map((g) => [g.id, []]))
  const none: Agent[] = []
  for (const a of rest) {
    const list = by.get(a.group ?? '')
    if (list) list.push(a)
    else none.push(a)
  }
  const out: ConversationGroup[] = groups.map((g) => ({
    key: userGroupKey(g.id),
    title: g.name,
    agents: by.get(g.id) ?? [],
    group: g,
  }))
  if (none.length) out.push({ key: 'ungrouped', title: 'Ungrouped', agents: none })
  return out
}

/** By agent, in one list or by the user's groups: the conversations not pinned. */
export function conversationGroups(
  lists: Lists,
  organize: Organize,
  providerLabel: (id: string) => string,
  groups: UserGroup[] = [],
): ConversationGroup[] {
  const rest = shownConversations(lists, organize)
    .filter((a) => !a.pinned)
    .sort(newestFirst(organize.sort))
  if (organize.mode === 'list') return [{ key: 'recents', title: 'Recents', agents: rest }]
  if (organize.mode === 'group') return userGroups(rest, groups)
  const byAgent = new Map<string, Agent[]>()
  for (const a of rest) {
    let arr = byAgent.get(a.provider)
    if (!arr) {
      arr = []
      byAgent.set(a.provider, arr)
    }
    arr.push(a)
  }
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
  const idx = getSidebarIndex(lists.agents)
  const agents: Record<string, Agent> = {}
  const keep = new Set<string>()
  for (const a of idx.all) {
    if (!ofAgent(a, organize.agent)) continue
    agents[a.id] = a
    if (a.workspaceId) keep.add(a.workspaceId)
  }
  const workspaces: Record<string, Workspace> = {}
  for (const [id, w] of Object.entries(lists.workspaces)) {
    if (keep.has(id) || w.pinned) workspaces[id] = w
  }
  return { ...lists, agents, workspaces, sort: organize.sort }
}

/** ⌘1–⌘9's rows as the sidebar is organized: Pinned, then the rest. */
export function organizedEntries(
  lists: Lists,
  collapsed: string[],
  organize: Organize,
  providerLabel: (id: string) => string,
  userGroupList: UserGroup[] = [],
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
  const rest = conversationGroups(lists, organize, providerLabel, userGroupList)
    .filter((g) => !collapsed.includes(g.key))
    .flatMap((g) => g.agents.map(conversation))
  return [...pinned, ...rest]
}
