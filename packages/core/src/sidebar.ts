import { type Agent, folderName, isSupervisedWorker, type Project, type Workspace } from './model'

export const CONVERSATIONS_SHOWN = 8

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

const listed = (a: Agent, hidden: Set<string>): boolean =>
  !a.archived && !isSupervisedWorker(a) && !(a.scheduled && a.workspaceId !== undefined && hidden.has(a.workspaceId))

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
  project?: Project
  workspaces: Workspace[]
  conversations: Agent[]
}

export const groupKey = (g: Group): string => g.project?.id ?? 'pinned'

export interface Lists {
  projects: Record<string, Project>
  workspaces: Record<string, Workspace>
  agents: Record<string, Agent>
  order: string[]
  open?: string
  sort?: SidebarSort
}

function hiddenFor(idx: SidebarIndex, open?: string): Set<string> {
  if (!open || !idx.hiddenDefault.has(open)) return idx.hiddenDefault
  const next = new Set(idx.hiddenDefault)
  next.delete(open)
  return next
}

export function groups({ projects, workspaces, agents, order, open, sort = 'updated' }: Lists): Group[] {
  const idx = getSidebarIndex(agents)
  const allAgents = idx.all
  const hidden = hiddenFor(idx, open)
  const shown = Object.values(workspaces).filter((w) => !w.archiving && !hidden.has(w.id))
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

export function workspaceConversations(agents: Record<string, Agent>, workspaceId: string, open?: string): Agent[] {
  const idx = getSidebarIndex(agents)
  const list = open === workspaceId ? idx.byWorkspaceAll.get(workspaceId) : idx.byWorkspaceDefault.get(workspaceId)
  return list ? list.slice() : []
}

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
  const conversations = workspaceConversations(agents, w.id, open)
  if (sort !== 'created' && conversations.length > 1) conversations.sort(newestFirst(sort))
  if (conversations.length && conversations.every((a) => a.pinned)) return { kind: 'none' }
  const unpinned = conversations.filter((a) => !a.pinned)
  const bare = !w.pinned && sameDir(w.directory, w.projectRoot) && unpinned.length === 0 && open !== w.id
  if (bare) return { kind: 'none' }
  if (unpinned.length > 1) return { kind: 'conversations', agents: unpinned }
  return { kind: 'workspace', workspace: w }
}

export function workspaceNamedBy(w: Workspace, agents: Record<string, Agent>): Agent | undefined {
  return workspaceShownAgent(w, agents) ?? workspaceConversations(agents, w.id, w.id)[0]
}

export function workspaceTitle(w: Workspace, agents: Record<string, Agent>): string {
  const newest = workspaceNamedBy(w, agents)
  return newest ? conversationTitle(newest) : w.name || w.branch || w.projectName || folderName(w.directory)
}

export interface PinChanges {
  agents: [string, boolean][]
  workspaces: [string, boolean][]
}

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

export const rowPinned = (row: { agent?: Agent; workspace?: Workspace }): boolean =>
  !!row.agent?.pinned || !!row.workspace?.pinned

export function workspaceShownAgent(w: Workspace, agents: Record<string, Agent>): Agent | undefined {
  const all = workspaceConversations(agents, w.id)
  const unpinned = all.filter((a) => !a.pinned)
  return (unpinned.length ? unpinned : all).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
}

export function workspaceStatus(w: Workspace, agents: Record<string, Agent>): RowStatus {
  return mostUrgent(workspaceConversations(agents, w.id).map((a) => rowStatus(a, agents)))
}

export type SidebarEntry = { kind: 'conversation'; agentId: string } | { kind: 'workspace'; workspaceId: string }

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

export function sidebarEntries(lists: Lists, collapsed: string[]): SidebarEntry[] {
  return groups(lists)
    .filter((g) => !collapsed.includes(groupKey(g)))
    .flatMap((g) => groupEntries(g, lists))
}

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

export type SidebarMode = 'project' | 'agent' | 'list' | 'group'
export type SidebarSort = 'updated' | 'created'

export interface Organize {
  mode: SidebarMode
  sort: SidebarSort
  agent: string
}

export const DEFAULT_ORGANIZE: Organize = { mode: 'project', sort: 'updated', agent: 'all' }

export const sortStamp = (a: Agent, sort: SidebarSort): string =>
  sort === 'created' ? a.createdAt : a.lastUserMessageAt > a.updatedAt ? a.lastUserMessageAt : a.updatedAt

const newestFirst = (sort: SidebarSort) => (a: Agent, b: Agent) => sortStamp(b, sort).localeCompare(sortStamp(a, sort))

export const ofAgent = (a: Agent, agent: string): boolean => agent === 'all' || a.provider === agent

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
  key: string
  title: string
  agents: Agent[]
  group?: UserGroup
}

export interface UserGroup {
  id: string
  name: string
}

export const userGroupsOf = (p: Record<string, unknown>): UserGroup[] =>
  (Array.isArray(p.groups) ? (p.groups as Record<string, unknown>[]) : [])
    .filter((g) => typeof g.id === 'string' && typeof g.name === 'string')
    .map((g) => ({ id: g.id as string, name: g.name as string }))

export const userGroupKey = (id: string): string => `group:${id}`

export function groupOf(groups: UserGroup[], agent: Agent): UserGroup | undefined {
  return agent.group ? groups.find((g) => g.id === agent.group) : undefined
}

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

export function pinnedConversations(lists: Lists, organize: Organize): Agent[] {
  return shownConversations(lists, organize)
    .filter((a) => a.pinned)
    .sort(newestFirst(organize.sort))
}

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
