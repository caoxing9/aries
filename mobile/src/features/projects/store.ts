// The Projects tab's and the new conversation's state and requests: which
// projects are folded, the agent and model chosen last, the workspace last
// worked in, the projects with their workspaces as the tab lists them, where a workspace's row leads,
// the computer's folders (to add one as a project) and a conversation
// started in a project that has no workspace yet.

import * as SecureStore from 'expo-secure-store'
import { router } from 'expo-router'
import { create } from 'zustand'
import { defaultsFor } from '@aries/core/models'
import {
  agentOf,
  folderName,
  type Project,
  type Provider,
  providerAvailable,
  type Workspace,
  workspaceOf,
} from '@aries/core/model'
import { groups, hiddenRuns, workspaceConversations } from '@aries/core/sidebar'
import { type NewAgent, type NewAgentChoice, type SessionState, uuid } from '@aries/core/session'
import { session } from '@/lib/app'
import { notify } from '@/lib/notice'
import { movedEarlier } from '@/lib/earlier'

type Json = Record<string, unknown>

// ---------------------------------------------------------------------------
// Folded projects, kept between launches

const FOLDED_KEY = 'aries.projects.folded'

export const useFolded = create<{ folded: string[] }>(() => ({ folded: [] }))

let foldedRead = false

/** Reads the folded projects (once). */
export function loadFolded(): void {
  if (foldedRead) return
  foldedRead = true
  movedEarlier()
    .then(() => SecureStore.getItemAsync(FOLDED_KEY))
    .then((saved) => {
      const list = saved ? (JSON.parse(saved) as unknown) : []
      if (Array.isArray(list)) useFolded.setState({ folded: list.filter((x): x is string => typeof x === 'string') })
    })
    .catch(() => {})
}

export function toggleFolded(projectId: string): void {
  const { folded } = useFolded.getState()
  const next = folded.includes(projectId) ? folded.filter((id) => id !== projectId) : [...folded, projectId]
  useFolded.setState({ folded: next })
  SecureStore.setItemAsync(FOLDED_KEY, JSON.stringify(next)).catch(() => {})
}

// ---------------------------------------------------------------------------
// The agent and model a new conversation starts with

const CHOICE_KEY = 'aries.lastChoice'

export const useLastChoice = create<{ choice: NewAgentChoice | null }>(() => ({ choice: null }))

/** The open draft's agent and model, thinking and mode: the draft and the sheet that picks them share it. `touched` once picked by hand. */
export const useDraftChoice = create<{ choice: NewAgentChoice; touched: boolean }>(() => ({
  choice: { provider: '' },
  touched: false,
}))

export function chooseForDraft(choice: NewAgentChoice): void {
  useDraftChoice.setState({ choice, touched: true })
}

let choiceRead = false

export function loadLastChoice(): void {
  if (choiceRead) return
  choiceRead = true
  movedEarlier()
    .then(() => SecureStore.getItemAsync(CHOICE_KEY))
    .then((saved) => {
      const choice = saved ? (JSON.parse(saved) as NewAgentChoice) : null
      if (choice && typeof choice.provider === 'string') useLastChoice.setState({ choice })
    })
    .catch(() => {})
}

export function rememberChoice(choice: NewAgentChoice): void {
  useLastChoice.setState({ choice })
  SecureStore.setItemAsync(CHOICE_KEY, JSON.stringify(choice)).catch(() => {})
}

/** The last choice while its agent can still run, else Claude Code's defaults, else the first agent's that can. */
export function initialChoice(providers: Provider[], last: NewAgentChoice | null): NewAgentChoice {
  const usable = providers.filter(providerAvailable)
  const known = last && usable.find((p) => p.id === last.provider)
  if (known && last) {
    const model = last.model && known.models.some((m) => m.id === last.model) ? last.model : undefined
    return model ? last : defaultsFor(known)
  }
  return defaultsFor(usable.find((p) => p.id === 'claude') ?? usable[0])
}

// ---------------------------------------------------------------------------
// The workspace a new conversation starts in: the one last worked in here

const PLACE_KEY = 'aries.lastWorkspace'

export const useLastPlace = create<{ workspaceId: string | null }>(() => ({ workspaceId: null }))

let placeRead = false

export function loadLastPlace(): void {
  if (placeRead) return
  placeRead = true
  SecureStore.getItemAsync(PLACE_KEY)
    .then((saved) => {
      // One chosen since (a conversation opened) is newer than what was kept.
      if (saved && !useLastPlace.getState().workspaceId) useLastPlace.setState({ workspaceId: saved })
    })
    .catch(() => {})
}

/** A conversation opened or started in `workspaceId`: the next new one starts there. */
export function rememberPlace(workspaceId: string | undefined): void {
  if (!workspaceId || useLastPlace.getState().workspaceId === workspaceId) return
  useLastPlace.setState({ workspaceId })
  SecureStore.setItemAsync(PLACE_KEY, workspaceId).catch(() => {})
}

// ---------------------------------------------------------------------------
// The projects and their workspaces

export interface ProjectGroup {
  project: Project
  /** Its workspaces, the latest active first (the pinned among them). */
  workspaces: Workspace[]
}

const matches = (q: string, fields: (string | undefined)[]) => fields.some((f) => !!f && f.toLowerCase().includes(q))

/**
 * Each project, in the sidebar's order, with every workspace of it the
 * lists show (not being archived, not a schedule's hidden run); filtered
 * by `query` (a project's name keeps all of it).
 */
export function projectGroups(
  s: Pick<SessionState, 'projects' | 'workspaces' | 'agents'>,
  query: string,
): ProjectGroup[] {
  const hidden = hiddenRuns(Object.values(s.agents))
  const shown = Object.values(s.workspaces).filter((w) => !w.archiving && !hidden.has(w.id))
  const q = query.trim().toLowerCase()
  const out: ProjectGroup[] = []
  for (const g of groups({ projects: s.projects, workspaces: s.workspaces, agents: s.agents, order: [] })) {
    const project = g.project
    if (!project) continue
    const all = shown.filter((w) => w.projectId === project.id).sort((a, b) => b.activityAt.localeCompare(a.activityAt))
    if (!q || matches(q, [project.name, project.rootPath])) {
      out.push({ project, workspaces: all })
      continue
    }
    const some = all.filter((w) => matches(q, [w.name, w.branch, folderName(w.directory)]))
    if (some.length) out.push({ project, workspaces: some })
  }
  return out
}

/** The conversations of a workspace the lists show, the latest first. */
export function latestConversation(s: Pick<SessionState, 'agents'>, workspaceId: string) {
  return workspaceConversations(s.agents, workspaceId).sort((a, b) =>
    (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt),
  )[0]
}

/** A workspace's row pressed: its latest conversation, or a new one in it when it has none. */
export function openWorkspace(workspaceId: string): void {
  const s = session()?.store.getState()
  const latest = s && latestConversation(s, workspaceId)
  if (latest) router.push({ pathname: '/chat/[agentId]', params: { agentId: latest.id } })
  else router.push({ pathname: '/new', params: { workspaceId } })
}

/** A new conversation in a project that has no workspace yet. */
export function newInProject(projectId: string): void {
  router.push({ pathname: '/new', params: { projectId } })
}

// ---------------------------------------------------------------------------
// Starting a conversation

function agentInput(input: NewAgent, cwd: string): Json {
  const config: Json = { provider: input.provider, cwd }
  if (input.model) config.model = input.model
  if (input.modeId) config.modeId = input.modeId
  if (input.thinkingId) config.thinkingOptionId = input.thinkingId
  const agent: Json = { config, labels: {} }
  if (input.prompt.trim()) {
    agent.initialPrompt = input.prompt
    agent.clientMessageId = uuid()
  }
  return agent
}

/**
 * A conversation in the project's own folder, or in a new worktree of it
 * (`worktree`, from `base`, else from what the service takes for the
 * remote's main branch), its workspace made with it in one request
 * (`workspace.create.request`, as the Mac app's `createWorkspace`); the
 * agent's id, or null.
 */
export async function createInProject(
  project: Project,
  input: NewAgent,
  worktree?: { base?: string },
): Promise<string | null> {
  const s = session()
  if (!s) return null
  const source = worktree
    ? {
        kind: 'worktree',
        cwd: project.rootPath,
        action: 'branch-off',
        ...(worktree.base ? { baseBranch: worktree.base } : {}),
      }
    : { kind: 'directory', path: project.rootPath }
  try {
    const payload = await s.client.request(
      'workspace.create.request',
      { idempotencyKey: uuid(), source, agent: agentInput(input, project.rootPath) },
      120_000,
    )
    const workspace = workspaceOf(payload.workspace)
    if (workspace) s.store.setState((st) => ({ workspaces: { ...st.workspaces, [workspace.id]: workspace } }))
    const agent = agentOf(payload.agent)
    if (!agent) return null
    s.upsertAgent(agent)
    return agent.id
  } catch (error) {
    notify(`Could not create the workspace: ${(error as Error).message}`, 'error')
    return null
  }
}

/**
 * A repository's branches, to start a worktree from: the remote's main
 * one first (`origin/main`, as `origin/HEAD` names it; else `main` or
 * `master`; else the one the folder is on), its local copy next, the
 * folder's own, then the rest as git lists them. `main` is that first
 * one, the worktree's start unless another is picked.
 */
export async function branchesOf(cwd: string): Promise<{ list: string[]; main?: string }> {
  const s = session()
  if (!s) return { list: [] }
  const [found, status] = await Promise.all([
    s.client.request('branch_suggestions_request', { cwd, query: '', limit: 200 }),
    s.client.request('checkout_status_request', { cwd }).catch(() => ({}) as Json),
  ])
  const raw = Array.isArray(found.branches) ? (found.branches as unknown[]) : []
  // `origin/HEAD` lists as `origin`: a name for the main branch, not a branch of its own.
  const all = raw.filter((b): b is string => typeof b === 'string' && b !== 'origin' && !b.endsWith('/HEAD'))
  const remote = typeof status.baseRef === 'string' ? status.baseRef : undefined
  const current = typeof status.currentBranch === 'string' ? status.currentBranch : undefined
  const main =
    (remote && all.includes(remote) ? remote : undefined) ??
    ['origin/main', 'origin/master', 'main', 'master'].find((b) => all.includes(b)) ??
    current
  const local = main?.includes('/') ? main.replace(/^[^/]+\//, '') : undefined
  const rank = (b: string) => (b === main ? 0 : b === local ? 1 : b === current ? 2 : 3)
  return { list: [...all].sort((a, b) => rank(a) - rank(b)), main }
}

// ---------------------------------------------------------------------------
// The computer's folders

/** The computer's home folder, as its projects' paths show it (`/Users/name`), or null. */
export function knownHome(s: Pick<SessionState, 'projects' | 'workspaces'>): string | null {
  const paths = [
    ...Object.values(s.projects).map((p) => p.rootPath),
    ...Object.values(s.workspaces).map((w) => w.projectRoot),
  ]
  for (const p of paths) {
    const m = /^\/(Users|home)\/[^/]+/.exec(p)
    if (m) return m[0]
  }
  return null
}

/** The computer's home folder: as its projects show it, else asked of it (a folder in it, its parent), else `/`. */
export async function hostHome(): Promise<string> {
  const s = session()
  if (!s) return '/'
  const known = knownHome(s.store.getState())
  if (known) return known
  try {
    const found = await findFolders('~/')
    if (found[0]) return parentOf(found[0])
  } catch {
    // `/` then.
  }
  return '/'
}

export const parentOf = (path: string): string => path.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/'

/** The folders in `cwd` (an absolute path on the computer), by name, hidden ones left out. */
export async function listFolders(cwd: string): Promise<string[]> {
  const s = session()
  if (!s) throw new Error('Not connected')
  const p = await s.client.request('file_explorer_request', { cwd, path: '.', mode: 'list' })
  if (typeof p.error === 'string' && p.error) throw new Error(p.error)
  const raw = (p.directory as Json | undefined)?.entries
  const list = (Array.isArray(raw) ? raw : []) as Json[]
  const base = cwd.replace(/\/+$/, '')
  return list
    .filter((e) => e.kind === 'directory' && typeof e.name === 'string' && !(e.name as string).startsWith('.'))
    .map((e) => `${base}/${e.name as string}`)
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
}

/**
 * Folders whose names start with what `path`'s last part says, in the
 * folder before it (`~/code/so`: those in `~/code` starting with `so`),
 * as absolute paths (`directory_suggestions_request`).
 */
export async function findFolders(path: string): Promise<string[]> {
  const s = session()
  if (!s) return []
  const p = await s.client.request('directory_suggestions_request', {
    query: path,
    includeFiles: false,
    includeDirectories: true,
    limit: 40,
  })
  const entries = Array.isArray(p.entries) ? (p.entries as Json[]) : []
  const dirs = entries.length
    ? entries.filter((e) => e.kind === 'directory' && typeof e.path === 'string').map((e) => e.path as string)
    : (Array.isArray(p.directories) ? p.directories : []).filter((d): d is string => typeof d === 'string')
  return dirs.filter((d) => !folderName(d).startsWith('.'))
}
