// The projects and their workspaces as the sidebar lists them, ported from
// the NSH app (`store::groups`, `ui/shared/projects.rs`): the pinned first
// (workspaces and conversations pinned on their own), then each project,
// its workspaces newest first. A workspace with several conversations
// shows each as a row of its own; with one, its own row; the project's own
// folder with none in it, no row at all.

import type { Agent, Project, Workspace } from './model'
import { folderName } from './model'

/** How many of a workspace's conversations show before "Show more". */
export const CONVERSATIONS_SHOWN = 8

/** What a row says of its conversation (`kit::Status`). */
export type RowStatus = 'idle' | 'running' | 'needs-you' | 'done' | 'failed'

/**
 * What a conversation asks of the user, as the sidebar marks it: an approval
 * or a question (needs you), a failure not yet seen, its work, a finished
 * turn not yet seen (done); nothing once seen.
 */
export function rowStatus(a: Agent): RowStatus {
  const unseen = a.requiresAttention
  if (a.pending.length || (unseen && a.attentionReason === 'needs_input')) return 'needs-you'
  if (unseen && (a.status === 'error' || a.attentionReason === 'error')) return 'failed'
  if (a.status === 'running' || a.status === 'initializing') return 'running'
  return unseen ? 'done' : 'idle'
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

/** A conversation of the lists: its own (not a sub-agent's), not archived, not a schedule's hidden run. */
const listed = (a: Agent, hidden: Set<string>): boolean =>
  !a.archived && !a.parentId && !(a.scheduled && a.workspaceId !== undefined && hidden.has(a.workspaceId))

/**
 * The workspaces that are a schedule's runs and stay out of the lists: every
 * one of their conversations was started by a schedule, and it is not the
 * one open. They are under the schedule's runs.
 */
export function hiddenRuns(agents: Agent[], open?: string): Set<string> {
  const runs = new Set<string>()
  const others = new Set<string>()
  for (const a of agents) {
    if (a.parentId || !a.workspaceId) continue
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
}

/** The sidebar's groups: the pinned (when there are any), then each project with its own. */
export function groups({ projects, workspaces, agents, order, open }: Lists): Group[] {
  const allAgents = Object.values(agents)
  const hidden = hiddenRuns(allAgents, open)
  const shown = Object.values(workspaces).filter((w) => !w.archiving && !hidden.has(w.id))
  const list: Project[] = Object.values(projects)
  for (const w of shown) {
    if (!list.some((p) => p.id === w.projectId)) {
      list.push({ id: w.projectId, name: w.projectName || folderName(w.projectRoot), rootPath: w.projectRoot, kind: '' })
    }
  }
  const activity = (p: Project) =>
    shown.filter((w) => w.projectId === p.id).reduce((max, w) => (w.activityAt > max ? w.activityAt : max), '')
  list.sort((a, b) => activity(b).localeCompare(activity(a)) || a.name.localeCompare(b.name))
  // The user's order, from dragging: projects it does not have yet come first, then the ordered ones.
  const place = (p: Project) => {
    const i = order.indexOf(p.id)
    return i < 0 ? -1 : i
  }
  list.sort((a, b) => place(a) - place(b))

  const out: Group[] = []
  const ids = new Set(shown.map((w) => w.id))
  const pinned = shown.filter((w) => w.pinned).sort((a, b) => b.activityAt.localeCompare(a.activityAt))
  const conversations = allAgents
    .filter((a) => a.pinned && listed(a, hidden) && !!a.workspaceId && ids.has(a.workspaceId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  if (pinned.length || conversations.length) out.push({ workspaces: pinned, conversations })
  for (const project of list) {
    const ws = shown.filter((w) => w.projectId === project.id && !w.pinned).sort((a, b) => b.activityAt.localeCompare(a.activityAt))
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

export function workspaceEntry(w: Workspace, agents: Record<string, Agent>, open?: string): Entry {
  const conversations = workspaceConversations(agents, w.id)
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
  const newest = workspaceConversations(agents, w.id).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
  return newest ? conversationTitle(newest) : w.name || w.branch || w.projectName || folderName(w.directory)
}

/** The newest conversation a workspace row names (a rename names it). */
export function workspaceShownAgent(w: Workspace, agents: Record<string, Agent>): Agent | undefined {
  return workspaceConversations(agents, w.id).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
}

/** A workspace row's mark: its conversations' most urgent. */
export function workspaceStatus(w: Workspace, agents: Record<string, Agent>): RowStatus {
  return mostUrgent(workspaceConversations(agents, w.id).map(rowStatus))
}

/** What a row of the sidebar opens. */
export type SidebarEntry = { kind: 'conversation'; agentId: string } | { kind: 'workspace'; workspaceId: string }

/** The rows that open a conversation, top to bottom, folded ones left out: what ⌘1–⌘9 open. */
export function sidebarEntries(lists: Lists, collapsed: string[]): SidebarEntry[] {
  const out: SidebarEntry[] = []
  for (const g of groups(lists)) {
    if (collapsed.includes(groupKey(g))) continue
    if (!g.project) out.push(...g.conversations.map((a): SidebarEntry => ({ kind: 'conversation', agentId: a.id })))
    for (const w of g.workspaces) {
      const entry = workspaceEntry(w, lists.agents, lists.open)
      if (entry.kind === 'conversations') {
        out.push(...entry.agents.slice(0, CONVERSATIONS_SHOWN).map((a): SidebarEntry => ({ kind: 'conversation', agentId: a.id })))
      } else if (entry.kind === 'workspace') out.push({ kind: 'workspace', workspaceId: w.id })
    }
  }
  return out
}

/** The label colours the NSH app has (`kit::label_tone`), light and dark. */
export const LABEL_COLORS = ['violet', 'sky', 'emerald', 'orange', 'pink', 'indigo', 'teal', 'red', 'amber', 'slate'] as const
