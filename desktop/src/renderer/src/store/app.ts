import { create } from 'zustand'
import { AppClient } from '@/lib/appClient'
import { loopback } from '@/lib/client'
import { agentOf, workspaceOf } from '@aries/core/model'
import {
  agentsOfWorkspace,
  createSession,
  emptySession,
  evictTimelines,
  type NewAgent,
  type NewAgentChoice,
  type NewWorkspace,
  type SendExtra,
  type SessionState,
  type StreamScheduler,
  type Timeline,
} from '@aries/core/session'
import { type NoticeAction, showNotice } from './notice'
import { share, shareNow } from './share'

type Json = Record<string, unknown>

const STREAM_FLUSH_MS = 32
const MAX_CACHED_TIMELINES = 30

export type View =
  | { kind: 'home' }
  | { kind: 'new'; projectId?: string; scoped?: boolean }
  | { kind: 'workspace'; workspaceId: string; agentId?: string }
  | { kind: 'page'; page: string; params?: Record<string, string> }

export interface Notice {
  id: string
  message: string
  tone: 'info' | 'error'
}

export type { NewAgent, NewAgentChoice, NewWorkspace, SendExtra, Timeline }
export { agentsOfWorkspace, evictTimelines }

interface State extends SessionState {
  view: View
  drafting: string | null
  drafts: Record<string, string>
  lastChoice: NewAgentChoice | null
  returnTo: { view: View; drafting: string | null } | null
}

function loadChoice(): NewAgentChoice | null {
  try {
    const saved = JSON.parse(localStorage.getItem('aries.lastChoice') ?? 'null') as NewAgentChoice | null
    return saved?.provider ? saved : null
  } catch {
    return null
  }
}

export const useApp = create<State>(() => ({
  ...emptySession(),
  view: { kind: 'home' },
  drafting: null,
  drafts: {},
  lastChoice: loadChoice(),
  returnTo: null,
}))

export const isNewComposer = (key: string): boolean => key === 'new' || key.startsWith('new:')

share('app', useApp, { keys: ['drafts'], own: isNewComposer, debounceMs: 250 })

export const shareDraftsNow = (): void => shareNow('app')

export function setDraft(key: string, text: string): void {
  useApp.setState((s) => ({ drafts: { ...s.drafts, [key]: text } }))
}

export function rememberChoice(choice: NewAgentChoice): void {
  localStorage.setItem('aries.lastChoice', JSON.stringify(choice))
  useApp.setState({ lastChoice: choice })
}

const set = useApp.setState
const get = useApp.getState

export const client = new AppClient(
  loopback(() => window.aries.endpoint()),
  { stableMs: 10_000 },
)

export function notify(message: string, tone: Notice['tone'] = 'info', action?: NoticeAction): void {
  showNotice(message, tone, action)
}

export const failed = (what: string) => (error: unknown) => notify(`${what}: ${(error as Error).message}`, 'error')

export const openAgentId = (): string | undefined => {
  const view = get().view
  return view.kind === 'workspace' ? view.agentId : undefined
}

function createRafVisibilityScheduler(): StreamScheduler {
  let raf: number | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let doc: Document | null = null
  let pending: (() => void) | null = null

  const cancel = () => {
    if (raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
    if (timer !== null) clearTimeout(timer)
    raf = timer = pending = null
  }
  const fire = () => {
    const run = pending
    cancel()
    run?.()
  }
  const onHide = () => {
    if (typeof document !== 'undefined' && document.hidden && raf !== null) fire()
  }
  const queueRaf = () => {
    raf = requestAnimationFrame(() => {
      raf = null
      fire()
    })
  }

  return {
    schedule(flush) {
      if (raf !== null || timer !== null) return cancel
      if (typeof document !== 'undefined' && doc !== document) {
        doc?.removeEventListener('visibilitychange', onHide)
        doc = document
        document.addEventListener('visibilitychange', onHide)
      }
      pending = flush
      const hidden = typeof document !== 'undefined' && document.hidden
      if (!hidden && typeof requestAnimationFrame === 'function') return (queueRaf(), cancel)
      if (typeof document === 'undefined' && typeof requestAnimationFrame !== 'function') return (fire(), () => {})
      timer = setTimeout(() => {
        timer = null
        if (!(typeof document !== 'undefined' && document.hidden) && typeof requestAnimationFrame === 'function')
          queueRaf()
        else fire()
      }, STREAM_FLUSH_MS)
      return cancel
    },
    dispose() {
      cancel()
      doc?.removeEventListener('visibilitychange', onHide)
      doc = null
    },
  }
}

export const session = createSession(
  client,
  {
    notify,
    watching: (agentId) => openAgentId() === agentId && (typeof document === 'undefined' || document.hasFocus()),
    onAgentRemoved: (agentId) => {
      set((s) => {
        if (!(agentId in s.drafts)) return s
        const { [agentId]: _gone, ...drafts } = s.drafts
        return { drafts }
      })
    },
    onWorkspaceRemoved: (workspaceId) => {
      set((s) => (s.view.kind === 'workspace' && s.view.workspaceId === workspaceId ? { view: { kind: 'home' } } : s))
    },
  },
  {
    store: useApp,
    maxCachedTimelines: MAX_CACHED_TIMELINES,
    protectRunningTimelines: true,
    autoWatchSupervisedWorkers: true,
    extraSessionEvents: ['todo_update', 'plugin.signed_out'],
    streamScheduler: createRafVisibilityScheduler(),
  },
)

const syncOpenWatch = session.createWatchSlot()
useApp.subscribe(() => syncOpenWatch(openAgentId() ?? null))

export const setPinnedWatchAgent = session.createWatchSlot()

export const {
  upsertAgent,
  removeAgent,
  upsertBoard,
  loadBoards,
  bufferStreamItem,
  scheduleStreamFlush,
  onServiceEvent,
  onConnected,
  loadSidebarGroups,
  saveSidebarGroups,
  setAgentGroup,
  loadLabels,
  cutTimeline,
  loadTimeline,
  loadOlder,
  clearAttention,
  sendMessage,
  stopAgent,
  cancelContinue,
  retryRecovery,
  answerPermission,
  snoozePermission,
  setAgentMode,
  renameAgent,
  pinAgent,
  muteAgent,
  setAgentAdditionalDirectories,
  renameWorkspace,
  pinWorkspace,
  markUnread,
  recoverWorkspace,
  setLabel,
  start: startClient,
  flushStream: flushPendingStreams,
} = session

export const showHome = (): void => set({ view: { kind: 'home' }, drafting: null })

export function showPage(page: string, params?: Record<string, string>): void {
  const { view, drafting, returnTo } = get()
  set({
    view: { kind: 'page', page, params },
    drafting: null,
    returnTo: view.kind === 'page' ? returnTo : { view, drafting },
  })
}

export function goBack(): void {
  const { returnTo } = get()
  set({ view: returnTo?.view ?? { kind: 'home' }, drafting: returnTo?.drafting ?? null, returnTo: null })
}

export const showNewWorkspace = (projectId?: string): void => set({ view: { kind: 'new', projectId }, drafting: null })

const newChatListeners = new Set<(projectId: string) => void>()

export function newChatIn(projectId: string): void {
  for (const listener of newChatListeners) listener(projectId)
  set({ view: { kind: 'new', projectId, scoped: true }, drafting: null })
}

export function onNewChat(listener: (projectId: string) => void): () => void {
  newChatListeners.add(listener)
  return () => newChatListeners.delete(listener)
}

export function newChatHere(): void {
  const { view, workspaces } = get()
  const projectId =
    view.kind === 'workspace'
      ? workspaces[view.workspaceId]?.projectId
      : view.kind === 'new' && view.scoped
        ? view.projectId
        : undefined
  if (projectId) newChatIn(projectId)
  else showNewWorkspace()
}

export function openWorkspace(workspaceId: string): void {
  const state = get()
  const agents = agentsOfWorkspace(state.agents, workspaceId)
  const agent = [...agents].sort((a, b) =>
    (b.lastUserMessageAt || b.updatedAt).localeCompare(a.lastUserMessageAt || a.updatedAt),
  )[0]
  if (agent) openAgent(agent.id)
  else set({ view: { kind: 'workspace', workspaceId }, drafting: workspaceId })
  if (state.workspaces[workspaceId]?.status) session.clearWorkspaceAttention(workspaceId)
}

export function openAgent(agentId: string): void {
  const agent = get().agents[agentId]
  if (!agent?.workspaceId) return
  set({ view: { kind: 'workspace', workspaceId: agent.workspaceId, agentId }, drafting: null })
  session.openAgent(agentId)
}

export const draftAgent = (workspaceId: string): void =>
  set({ view: { kind: 'workspace', workspaceId }, drafting: workspaceId })

type SidebarRow = { kind: 'conversation'; agentId: string } | { kind: 'workspace'; workspaceId: string }

let sidebarRows: () => SidebarRow[] = () => []

export const setSidebarRows = (rows: () => SidebarRow[]): void => {
  sidebarRows = rows
}

function openBeside(gone: (row: SidebarRow) => boolean): boolean {
  const view = get().view
  if (view.kind !== 'workspace') return false
  const rows = sidebarRows()
  const at = rows.findIndex((r) =>
    r.kind === 'conversation' ? r.agentId === view.agentId : r.workspaceId === view.workspaceId,
  )
  if (at < 0) return false
  const next =
    rows.slice(at + 1).find((r) => !gone(r)) ??
    rows
      .slice(0, at)
      .reverse()
      .find((r) => !gone(r))
  if (!next) return false
  if (next.kind === 'conversation') openAgent(next.agentId)
  else openWorkspace(next.workspaceId)
  return true
}

export function archiveAgent(agentId: string): void {
  const { view, agents } = get()
  if (view.kind === 'workspace' && view.agentId === agentId) {
    const workspaceId = view.workspaceId
    const others = agentsOfWorkspace(agents, workspaceId).some((a) => a.id !== agentId)
    const ownRow = sidebarRows().some((r) => r.kind === 'workspace' && r.workspaceId === workspaceId)
    if (others && ownRow) openWorkspace(workspaceId)
    else if (
      !openBeside((r) => (r.kind === 'conversation' ? r.agentId === agentId : r.workspaceId === workspaceId && !others))
    )
      showHome()
  }
  void session.archiveAgent(agentId)
}

export async function createAgent(workspaceId: string, input: NewAgent): Promise<boolean> {
  const agentId = await session.createAgent(workspaceId, input)
  if (!agentId) return false
  session.seedFirstMessage(agentId, input)
  openAgent(agentId)
  return true
}

export function openMade(payload: Json, input: NewAgent): void {
  const workspace = workspaceOf(payload.workspace)
  if (workspace) session.upsertWorkspace(workspace)
  const agent = agentOf(payload.agent)
  if (agent) {
    session.upsertAgent(agent)
    session.seedFirstMessage(agent.id, input)
    openAgent(agent.id)
  } else if (workspace) {
    openWorkspace(workspace.id)
  }
}

export async function createWorkspace(input: NewWorkspace): Promise<boolean> {
  const payload = await session.createWorkspace(input)
  if (!payload) return false
  const workspace = workspaceOf(payload.workspace)
  const agent = agentOf(payload.agent)
  if (agent) {
    session.seedFirstMessage(agent.id, input)
    openAgent(agent.id)
  } else if (workspace) {
    openWorkspace(workspace.id)
  }
  return true
}

export async function addProject(): Promise<void> {
  const cwd = await window.aries.pickFolder()
  if (!cwd) return
  const project = await session.addProject(cwd)
  if (project) showNewWorkspace(project.id)
}

export function archiveWorkspace(workspaceId: string): void {
  const { view, agents } = get()
  if (view.kind === 'workspace' && view.workspaceId === workspaceId) {
    const gone = (r: SidebarRow) =>
      r.kind === 'workspace' ? r.workspaceId === workspaceId : agents[r.agentId]?.workspaceId === workspaceId
    if (!openBeside(gone)) showHome()
  }
  void session.archiveWorkspace(workspaceId)
  notify('Archived', 'info', {
    label: 'Undo',
    run: () => void session.undoArchiveWorkspace(workspaceId),
  })
}
