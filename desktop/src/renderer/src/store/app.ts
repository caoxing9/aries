import { create } from 'zustand'
import { AppClient } from '@/lib/appClient'
import { type ConnState, loopback } from '@/lib/client'
import {
  type Agent,
  agentOf,
  agentsOf,
  boardOf,
  type CollabBoard,
  isRunning,
  isSupervisedWorker,
  type Project,
  projectOf,
  type Provider,
  providerOf,
  type Workspace,
  workspaceOf,
} from '@aries/core/model'
import { agentInput, keepUnconfirmed, type NewAgent, type NewAgentChoice } from '@aries/core/session'
import { type UserGroup, userGroupsOf } from '@aries/core/sidebar'
import {
  applyLive,
  applyLiveBatch,
  type Cursor,
  cutBefore,
  type Item,
  itemOf,
  type Earlier,
  olderAsk,
  refreshTail,
  type TimelineTailEvent,
  withOlder,
} from '@aries/core/timeline'
import { type NoticeAction, showNotice } from './notice'
import { share } from './share'

type Json = Record<string, unknown>

const MAX_CACHED_TIMELINES = 30

export interface Timeline {
  items: Item[]
  hasOlder: boolean
  startCursor?: Cursor
  endCursor?: Cursor
  earlier?: Earlier
  gap?: boolean
  loading: boolean
  loadingOlder: boolean
  error?: string
}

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

export type { NewAgent, NewAgentChoice }

interface State {
  conn: ConnState
  projects: Record<string, Project>
  workspaces: Record<string, Workspace>
  agents: Record<string, Agent>
  boards: Record<string, CollabBoard>
  providers: Provider[]
  timelines: Record<string, Timeline>
  view: View
  drafting: string | null
  drafts: Record<string, string>
  lastChoice: NewAgentChoice | null
  loaded: boolean
  labelColors: Record<string, string>
  sidebarGroups: UserGroup[]
  returnTo: { view: View; drafting: string | null } | null
}

export const useApp = create<State>(() => ({
  conn: { status: 'connecting', attempt: 0 },
  projects: {},
  workspaces: {},
  agents: {},
  boards: {},
  providers: [],
  timelines: {},
  view: { kind: 'home' },
  drafting: null,
  drafts: {},
  lastChoice: loadChoice(),
  loaded: false,
  labelColors: {},
  sidebarGroups: [],
  returnTo: null,
}))

function loadChoice(): NewAgentChoice | null {
  try {
    const saved = JSON.parse(localStorage.getItem('aries.lastChoice') ?? 'null') as NewAgentChoice | null
    return saved?.provider ? saved : null
  } catch {
    return null
  }
}

export const isNewComposer = (key: string): boolean => key === 'new' || key.startsWith('new:')

share('app', useApp, { keys: ['drafts'], own: isNewComposer, debounceMs: 250 })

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

const byId = <T extends { id: string }>(list: T[]): Record<string, T> => Object.fromEntries(list.map((x) => [x.id, x]))

export function upsertAgent(agent: Agent): void {
  const prev = get().agents[agent.id]
  if (!prev || prev.status !== agent.status) flushPendingStreams(agent.id)
  set((s) => {
    const agents = { ...s.agents, [agent.id]: agent }
    if (agent.archived && isSupervisedWorker(agent) && pinnedWatchId !== agent.id && s.timelines[agent.id]) {
      timelineOrder.delete(agent.id)
      const { [agent.id]: _evicted, ...timelines } = s.timelines
      return { agents, timelines }
    }
    return { agents }
  })
  const runningChanged =
    isSupervisedWorker(agent) && (!prev || isRunning(prev) !== isRunning(agent) || prev.archived !== agent.archived)
  if (runningChanged) {
    syncTimelineSubscription()
    if (!agent.archived && isRunning(agent) && !get().timelines[agent.id]) {
      void fetchTimelineTail(agent.id)
    }
  }
}

export function removeAgent(id: string): void {
  pendingStreams.delete(id)
  timelineOrder.delete(id)
  timelineTailRequests.delete(id)
  timelineTailEvents.delete(id)
  set((s) => {
    const { [id]: _gone, ...agents } = s.agents
    const nextBoards = s.boards[id] ? Object.fromEntries(Object.entries(s.boards).filter(([k]) => k !== id)) : s.boards
    const nextTimelines = s.timelines[id]
      ? (() => {
          const { [id]: _goneTl, ...timelines } = s.timelines
          return timelines
        })()
      : s.timelines
    const nextDrafts =
      id in s.drafts
        ? (() => {
            const { [id]: _goneDraft, ...drafts } = s.drafts
            return drafts
          })()
        : s.drafts
    return { agents, boards: nextBoards, timelines: nextTimelines, drafts: nextDrafts }
  })
  syncTimelineSubscription()
}

export function upsertBoard(board: CollabBoard): void {
  set((s) => ({ boards: { ...s.boards, [board.id]: board } }))
}

function removeBoard(boardId: string): void {
  set((s) => {
    if (!s.boards[boardId]) return s
    const { [boardId]: _gone, ...boards } = s.boards
    return { boards }
  })
}

export function loadBoards(): void {
  client
    .request('agent.board.list.request', {})
    .then((p) => {
      const list = Array.isArray(p.boards) ? p.boards : []
      const parsed = list.map(boardOf).filter((b): b is CollabBoard => !!b)
      set({ boards: byId(parsed) })
    })
    .catch(() => {})
}

const STREAM_FLUSH_MS = 32

interface PendingStreamBuffer {
  endCursor?: Cursor
  gap?: true
  items: Item[]
  assistantWs: string[] | null
  assistantWsAt?: string
  assistantFirst: Extract<Item, { kind: 'assistant' }> | null
  assistantRest: string[] | null
  assistantAt?: string
  reasoningFirst: Extract<Item, { kind: 'reasoning' }> | null
  reasoningRest: string[] | null
}

const timelineOrder = new Set<string>()
const pendingStreams = new Map<string, PendingStreamBuffer>()
const timelineTailRequests = new Map<string, number>()
const timelineTailEvents = new Map<string, { request: number; events: TimelineTailEvent[] }>()
let nextTimelineTailRequest = 0
let streamFlushRaf: number | null = null
let streamFlushTimeout: ReturnType<typeof setTimeout> | null = null
let lastStreamFlushAt = 0
let streamVisibilityDoc: Document | null = null

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

function emptyTimeline(): Timeline {
  return { items: [], hasOlder: false, loading: false, loadingOlder: false }
}

function flushBufferText(buf: PendingStreamBuffer): void {
  if (buf.assistantWs) {
    buf.items.push({ kind: 'assistant', text: buf.assistantWs.join(''), at: buf.assistantWsAt })
    buf.assistantWs = null
    buf.assistantWsAt = undefined
  }
  if (buf.assistantFirst) {
    buf.items.push(buf.assistantFirst)
    if (buf.assistantRest) {
      buf.items.push({ kind: 'assistant', text: buf.assistantRest.join(''), at: buf.assistantAt })
      buf.assistantRest = null
    }
    buf.assistantFirst = null
    buf.assistantAt = undefined
  }
  if (buf.reasoningFirst) {
    buf.items.push(buf.reasoningFirst)
    if (buf.reasoningRest) {
      buf.items.push({ kind: 'reasoning', text: buf.reasoningRest.join('') })
      buf.reasoningRest = null
    }
    buf.reasoningFirst = null
  }
}

function materializeTimeline(base: Timeline, buf: PendingStreamBuffer): Timeline {
  flushBufferText(buf)
  const items = applyLiveBatch(base.items, buf.items)
  return {
    ...base,
    items,
    endCursor: buf.endCursor ?? base.endCursor,
    ...(buf.gap ? { gap: true as const } : {}),
  }
}

function currentTimeline(agentId: string): Timeline | undefined {
  const base = get().timelines[agentId]
  const buf = pendingStreams.get(agentId)
  if (!buf) return base
  return materializeTimeline(base ?? emptyTimeline(), buf)
}

export function bufferStreamItem(agentId: string, item: Item, payload: Json): boolean {
  const existing = get().timelines[agentId]
  let buf = pendingStreams.get(agentId)
  if (!buf) {
    if (!existing && !watchedAgentIds.has(agentId)) return false
    buf = {
      endCursor: existing?.endCursor,
      gap: existing?.gap ? true : undefined,
      items: [],
      assistantWs: null,
      assistantFirst: null,
      assistantRest: null,
      reasoningFirst: null,
      reasoningRest: null,
    }
  }
  const epoch = typeof payload.epoch === 'string' && payload.epoch ? payload.epoch : undefined
  const at = epoch && typeof payload.seq === 'number' ? { epoch, seq: payload.seq } : undefined
  const end = buf.endCursor
  if (at && end?.epoch === at.epoch && at.seq <= end.seq) return false
  const next = !!at && end?.epoch === at.epoch && at.seq === end.seq + 1
  buf.endCursor = at ?? end
  if (!next) buf.gap = true

  if (item.kind === 'assistant') {
    if (buf.reasoningFirst) flushBufferText(buf)
    if (buf.assistantFirst) {
      ;(buf.assistantRest ??= []).push(item.text)
      if (item.at !== undefined) buf.assistantAt = item.at
    } else if (item.text.trim()) {
      buf.assistantFirst = item
    } else if (buf.items.length > 0 || existing?.items.at(-1)?.kind === 'assistant') {
      ;(buf.assistantWs ??= []).push(item.text)
      if (item.at !== undefined) buf.assistantWsAt = item.at
    }
  } else if (item.kind === 'reasoning') {
    if (buf.assistantWs || buf.assistantFirst) flushBufferText(buf)
    if (buf.reasoningFirst) (buf.reasoningRest ??= []).push(item.text)
    else buf.reasoningFirst = item
  } else {
    flushBufferText(buf)
    buf.items.push(item)
  }

  pendingStreams.set(agentId, buf)
  return true
}

function touchTimelineOrder(agentId: string): void {
  timelineOrder.delete(agentId)
  timelineOrder.add(agentId)
}

export function evictTimelines(
  timelines: Record<string, Timeline>,
  agents: Record<string, Agent>,
  order: Set<string>,
  protectedIds: Set<string>,
  max = MAX_CACHED_TIMELINES,
): Record<string, Timeline> {
  const keys = Object.keys(timelines)
  if (keys.length <= max) return timelines
  let excess = keys.length - max
  let next: Record<string, Timeline> | null = null
  const candidates = order.size > 0 ? [...order] : keys
  for (const id of candidates) {
    if (excess <= 0) break
    if (!(id in timelines)) {
      order.delete(id)
      continue
    }
    if (protectedIds.has(id)) continue
    const agent = agents[id]
    if (agent && isRunning(agent)) continue
    if (!next) next = { ...timelines }
    delete next[id]
    order.delete(id)
    excess -= 1
  }
  return next ?? timelines
}

function applyTimelineEviction(
  timelines: Record<string, Timeline>,
  agents: Record<string, Agent>,
): Record<string, Timeline> {
  if (Object.keys(timelines).length <= MAX_CACHED_TIMELINES) return timelines
  const keep = new Set<string>(watchedAgentIds)
  const open = openAgentId()
  if (open) keep.add(open)
  if (pinnedWatchId) keep.add(pinnedWatchId)
  for (const id of pendingStreams.keys()) keep.add(id)
  return evictTimelines(timelines, agents, timelineOrder, keep, MAX_CACHED_TIMELINES)
}

function cancelStreamFlush(): void {
  if (streamFlushRaf !== null) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(streamFlushRaf)
    streamFlushRaf = null
  }
  if (streamFlushTimeout !== null) {
    clearTimeout(streamFlushTimeout)
    streamFlushTimeout = null
  }
}

function onStreamVisibilityChange(): void {
  if (typeof document !== 'undefined' && document.hidden && streamFlushRaf !== null) {
    cancelStreamFlush()
    flushPendingStreams()
  }
}

function ensureStreamVisibilityListener(): void {
  if (typeof document === 'undefined' || streamVisibilityDoc === document) return
  if (streamVisibilityDoc) {
    streamVisibilityDoc.removeEventListener('visibilitychange', onStreamVisibilityChange)
  }
  streamVisibilityDoc = document
  document.addEventListener('visibilitychange', onStreamVisibilityChange)
}

export function flushPendingStreams(onlyAgentId?: string): void {
  if (onlyAgentId !== undefined) {
    const queued = pendingStreams.get(onlyAgentId)
    if (!queued) return
    pendingStreams.delete(onlyAgentId)
    if (pendingStreams.size === 0) cancelStreamFlush()
    touchTimelineOrder(onlyAgentId)
    set((s) => {
      const base = s.timelines[onlyAgentId] ?? emptyTimeline()
      const next = materializeTimeline(base, queued)
      return { timelines: applyTimelineEviction({ ...s.timelines, [onlyAgentId]: next }, s.agents) }
    })
    return
  }
  if (pendingStreams.size === 0) return
  cancelStreamFlush()
  lastStreamFlushAt = nowMs()
  const batch = [...pendingStreams.entries()]
  pendingStreams.clear()
  set((s) => {
    const next = { ...s.timelines }
    for (const [id, queued] of batch) {
      touchTimelineOrder(id)
      next[id] = materializeTimeline(s.timelines[id] ?? emptyTimeline(), queued)
    }
    return { timelines: applyTimelineEviction(next, s.agents) }
  })
}

export function scheduleStreamFlush(): void {
  if (streamFlushRaf !== null || streamFlushTimeout !== null) return
  ensureStreamVisibilityListener()
  const hidden = typeof document !== 'undefined' && document.hidden
  const wait = hidden ? STREAM_FLUSH_MS : Math.max(0, STREAM_FLUSH_MS - (nowMs() - lastStreamFlushAt))
  if (!hidden && wait === 0 && typeof requestAnimationFrame === 'function') {
    streamFlushRaf = requestAnimationFrame(() => {
      streamFlushRaf = null
      flushPendingStreams()
    })
    return
  }
  streamFlushTimeout = setTimeout(() => {
    streamFlushTimeout = null
    const nowHidden = typeof document !== 'undefined' && document.hidden
    if (!nowHidden && typeof requestAnimationFrame === 'function') {
      streamFlushRaf = requestAnimationFrame(() => {
        streamFlushRaf = null
        flushPendingStreams()
      })
    } else {
      flushPendingStreams()
    }
  }, wait)
}

function patchTimeline(agentId: string, patch: (t: Timeline) => Partial<Timeline>): void {
  flushPendingStreams(agentId)
  touchTimelineOrder(agentId)
  set((s) => {
    const current = s.timelines[agentId] ?? { items: [], hasOlder: false, loading: false, loadingOlder: false }
    const isNew = !(agentId in s.timelines)
    const updated = { ...s.timelines, [agentId]: { ...current, ...patch(current) } }
    return { timelines: isNew ? applyTimelineEviction(updated, s.agents) : updated }
  })
}

export const openAgentId = (): string | undefined => {
  const view = get().view
  return view.kind === 'workspace' ? view.agentId : undefined
}

export function agentsOfWorkspace(agents: Record<string, Agent>, workspaceId: string): Agent[] {
  return Object.values(agents)
    .filter((a) => a.workspaceId === workspaceId && !a.archived && !isSupervisedWorker(a))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

type EventHandler = (payload: Json, type: string) => void
const eventHandlers = new Map<string, Set<EventHandler>>()
const connectedHandlers = new Set<() => void>()

export function onServiceEvent(type: string, handler: EventHandler): () => void {
  const set = eventHandlers.get(type) ?? new Set()
  set.add(handler)
  eventHandlers.set(type, set)
  return () => set.delete(handler)
}

export function onConnected(handler: () => void): () => void {
  connectedHandlers.add(handler)
  if (client.state.status === 'open') handler()
  return () => connectedHandlers.delete(handler)
}

function emit(type: string, payload: Json): void {
  for (const key of [type, '*']) {
    for (const handler of eventHandlers.get(key) ?? []) {
      try {
        handler(payload, type)
      } catch (error) {
        console.error(`handler for ${type} failed`, error)
      }
    }
  }
}

let started = false

export function startClient(): void {
  if (started) return
  started = true
  client.onState((conn) => {
    set(conn.status === 'open' ? { conn } : { conn, loaded: false })
    if (conn.status === 'open') void sync()
  })
  client.onEvent((type, payload) => {
    onEvent(type, payload)
    emit(type, payload)
  })
  client.start()
}

async function sync(): Promise<void> {
  for (const handler of connectedHandlers) {
    try {
      handler()
    } catch (error) {
      console.error('connected handler failed', error)
    }
  }
  lastSubscribedKey = ''
  const agentId = openAgentId()
  if (agentId) void loadTimeline(agentId)
  client
    .request('session.events.set_subscription.request', {
      events: [
        'project.update',
        'agent_permission_request',
        'agent_permission_resolved',
        'agent_attention_required',
        'providers_snapshot_update',
        'board_update',
        'sidebar_groups_update',
        'todo_update',
      ],
    })
    .catch(() => {})
  await Promise.all([
    client.request('project.list.request').then((p) => {
      const list = Array.isArray(p.projects) ? p.projects : []
      set({ projects: byId(list.map(projectOf).filter((x): x is Project => !!x)) })
    }),
    client.request('fetch_workspaces_request', { page: { limit: 500 }, subscribe: {} }).then((p) => {
      const list = Array.isArray(p.entries) ? p.entries : []
      set({ workspaces: byId(list.map(workspaceOf).filter((x): x is Workspace => !!x)) })
    }),
    client.request('fetch_agents_request', { page: { limit: 500 }, subscribe: {} }).then((p) => {
      const loaded = agentsOf(p)
      set({ agents: byId(loaded) })
      syncTimelineSubscription()
      for (const a of loaded) {
        if (!a.archived && isSupervisedWorker(a) && isRunning(a) && !get().timelines[a.id]) {
          void fetchTimelineTail(a.id)
        }
      }
    }),
    client.request('get_providers_snapshot_request').then(setProviders),
  ])
    .catch(failed('Could not load'))
    .finally(() => client.state.status === 'open' && set({ loaded: true }))
  loadLabels()
  loadBoards()
  loadSidebarGroups()
}

export function loadSidebarGroups(): void {
  client
    .request('sidebar.group.list.request')
    .then((p) => set({ sidebarGroups: userGroupsOf(p) }))
    .catch(() => {})
}

export function saveSidebarGroups(groups: UserGroup[]): void {
  set({ sidebarGroups: groups })
  client
    .request('sidebar.group.set.request', { groups })
    .then((p) => set({ sidebarGroups: userGroupsOf(p) }))
    .catch((error) => {
      loadSidebarGroups()
      failed('Could not save the groups')(error)
    })
}

export function setAgentGroup(agentId: string, groupId: string | null): void {
  const agent = get().agents[agentId]
  if (agent) {
    const { group: _old, ...rest } = agent
    upsertAgent(groupId ? { ...rest, group: groupId } : rest)
  }
  client
    .request('update_agent_request', { agentId, labels: { 'aries.group': groupId ?? '' } })
    .catch(failed('Could not move the conversation'))
}

export function loadLabels(): void {
  client
    .request('workspace.label.list.request')
    .then((p) => {
      const list = Array.isArray(p.labels) ? (p.labels as Json[]) : []
      const colors: Record<string, string> = {}
      for (const l of list)
        if (typeof l.name === 'string') colors[l.name] = typeof l.color === 'string' ? l.color : 'violet'
      set({ labelColors: colors })
    })
    .catch(() => {})
}

function setProviders(payload: Json): void {
  if (payload.notModified === true) return
  const list = Array.isArray(payload.entries)
    ? payload.entries
    : Array.isArray(payload.providers)
      ? payload.providers
      : []
  set({ providers: list.map(providerOf).filter((p): p is Provider => !!p) })
}

function refetchAgent(agentId: string): void {
  client
    .request('fetch_agent_request', { agentId })
    .then((p) => {
      const agent = agentOf(p.agent)
      if (agent) upsertAgent(agent)
    })
    .catch(() => {})
}

function onEvent(type: string, payload: Json): void {
  const agentId = typeof payload.agentId === 'string' ? payload.agentId : undefined
  switch (type) {
    case 'project.update': {
      if (payload.kind === 'upsert') {
        const project = projectOf(payload.project)
        if (project) set((s) => ({ projects: { ...s.projects, [project.id]: project } }))
      } else if (payload.kind === 'remove' && typeof payload.projectId === 'string') {
        const id = payload.projectId
        set((s) => {
          const { [id]: _gone, ...projects } = s.projects
          return { projects }
        })
      }
      return
    }
    case 'workspace_update': {
      if (payload.kind === 'upsert') {
        const workspace = workspaceOf(payload.workspace)
        if (workspace) set((s) => ({ workspaces: { ...s.workspaces, [workspace.id]: workspace } }))
      } else if (payload.kind === 'remove' && typeof payload.id === 'string') {
        const id = payload.id
        set((s) => {
          const { [id]: _gone, ...workspaces } = s.workspaces
          const view = s.view.kind === 'workspace' && s.view.workspaceId === id ? { kind: 'home' as const } : s.view
          return { workspaces, view }
        })
      }
      return
    }
    case 'agent_update': {
      if (payload.kind === 'upsert') {
        const agent = agentOf(payload.agent)
        if (agent) upsertAgent(agent)
      } else if (payload.kind === 'remove' && agentId) {
        removeAgent(agentId)
      }
      return
    }
    case 'board_update': {
      if (payload.kind === 'upsert') {
        const board = boardOf(payload.board)
        if (board) upsertBoard(board)
      } else if (payload.kind === 'remove' && typeof payload.boardId === 'string') {
        removeBoard(payload.boardId)
      }
      return
    }
    case 'providers_snapshot_update':
      setProviders(payload)
      return
    case 'sidebar_groups_update':
      set({ sidebarGroups: userGroupsOf(payload) })
      return
    case 'agent_stream': {
      if (!agentId) return
      const event = (payload.event as Json | undefined) ?? {}
      switch (event.type) {
        case 'timeline': {
          const item = itemOf(event.item)
          if (!item) return
          const tail = timelineTailEvents.get(agentId)
          if (tail && tail.request === timelineTailRequests.get(agentId)) {
            const epoch = typeof payload.epoch === 'string' ? payload.epoch : ''
            const seq = typeof payload.seq === 'number' ? payload.seq : undefined
            if (epoch && seq !== undefined) tail.events.push({ epoch, seq, item })
          }
          if (!bufferStreamItem(agentId, item, payload)) return
          if (typeof window === 'undefined' || typeof requestAnimationFrame !== 'function') {
            flushPendingStreams(agentId)
          } else {
            scheduleStreamFlush()
          }
          return
        }
        case 'turn_completed':
        case 'turn_failed':
        case 'turn_canceled':
          flushPendingStreams(agentId)
          if (openAgentId() === agentId || watchedAgentIds.has(agentId)) {
            void loadTimeline(agentId, { quiet: true })
            if (openAgentId() === agentId && document.hasFocus()) clearAttention(agentId)
          }
          refetchAgent(agentId)
          return
        case 'permission_requested':
        case 'permission_resolved':
        case 'turn_started':
          refetchAgent(agentId)
          return
      }
      return
    }
    case 'agent.timeline.replacement':
      if (agentId) {
        flushPendingStreams(agentId)
        if (openAgentId() === agentId || watchedAgentIds.has(agentId)) {
          void loadTimeline(agentId, { quiet: true })
        }
      }
      return
    case 'agent_permission_request':
    case 'agent_permission_resolved':
    case 'agent_attention_required':
      if (agentId) refetchAgent(agentId)
      return
  }
}

const watchedAgentIds = new Set<string>()
let pinnedWatchId: string | null = null
let lastSubscribedKey = ''

export function setPinnedWatchAgent(agentId: string | null): void {
  if (pinnedWatchId === agentId) return
  pinnedWatchId = agentId
  syncTimelineSubscription()
}

function syncTimelineSubscription(extraId?: string): void {
  const next = new Set<string>()
  const open = openAgentId()
  if (open) next.add(open)
  if (pinnedWatchId) next.add(pinnedWatchId)
  if (extraId) next.add(extraId)
  for (const a of Object.values(get().agents)) {
    if (!a.archived && isSupervisedWorker(a) && isRunning(a)) next.add(a.id)
  }
  watchedAgentIds.clear()
  for (const id of next) watchedAgentIds.add(id)
  const sorted = [...next].sort()
  const key = sorted.join(',')
  if (key === lastSubscribedKey || client.state.status !== 'open') return
  lastSubscribedKey = key
  void client.request('agent.timeline.set_subscription.request', { agentIds: sorted }).catch(() => {
    lastSubscribedKey = ''
  })
}

const askTimeline = (agentId: string, body: Json) =>
  client.request('fetch_agent_timeline_request', { agentId, ...body, brief: true, projection: 'projected' })

async function refresh(agentId: string): Promise<void> {
  const request = ++nextTimelineTailRequest
  const stale = () => timelineTailRequests.get(agentId) !== request
  timelineTailRequests.set(agentId, request)
  timelineTailEvents.set(agentId, { request, events: [] })
  try {
    const fresh = await refreshTail({
      ask: (body) => askTimeline(agentId, body),
      current: () => currentTimeline(agentId),
      events: () => timelineTailEvents.get(agentId)?.events ?? [],
      stale,
      keepUnconfirmed,
    })
    if (!fresh || stale()) return
    timelineTailEvents.delete(agentId)
    patchTimeline(agentId, () => ({
      ...fresh.timeline,
      hasOlder: fresh.timeline.hasOlder === true,
      loading: false,
      error: undefined,
    }))
    const agent = agentOf(fresh.payload.agent)
    if (agent) upsertAgent(agent)
  } catch (error) {
    if (stale()) return
    timelineTailEvents.delete(agentId)
    throw error
  }
}

const fetchTimelineTail = (agentId: string): Promise<void> => refresh(agentId).catch(() => {})

export function cutTimeline(agentId: string, messageId: string): void {
  patchTimeline(agentId, (t) => ({ items: cutBefore(t.items, messageId) }))
}

export async function loadTimeline(agentId: string, { quiet = false } = {}): Promise<void> {
  if (!quiet) patchTimeline(agentId, () => ({ loading: true, error: undefined }))
  syncTimelineSubscription(agentId)
  try {
    await refresh(agentId)
  } catch (error) {
    patchTimeline(agentId, () => ({ loading: false, error: (error as Error).message }))
  }
}

export async function loadOlder(agentId: string): Promise<void> {
  const timeline = get().timelines[agentId]
  if (!timeline?.hasOlder || !timeline.startCursor || timeline.loadingOlder) return
  patchTimeline(agentId, () => ({ loadingOlder: true }))
  try {
    const payload = await askTimeline(agentId, olderAsk(timeline))
    patchTimeline(agentId, (t) => ({ ...withOlder(t, timeline, payload), loadingOlder: false }))
  } catch (error) {
    patchTimeline(agentId, () => ({ loadingOlder: false }))
    failed('Could not load earlier messages')(error)
  }
}

export function showHome(): void {
  set({ view: { kind: 'home' }, drafting: null })
}

export function showPage(page: string, params?: Record<string, string>): void {
  const { view, drafting, returnTo } = useApp.getState()
  set({
    view: { kind: 'page', page, params },
    drafting: null,
    returnTo: view.kind === 'page' ? returnTo : { view, drafting },
  })
}

export function goBack(): void {
  const { returnTo } = useApp.getState()
  set({ view: returnTo?.view ?? { kind: 'home' }, drafting: returnTo?.drafting ?? null, returnTo: null })
}

export function showNewWorkspace(projectId?: string): void {
  set({ view: { kind: 'new', projectId }, drafting: null })
}

export function newChatIn(projectId: string): void {
  for (const listener of newChatListeners) listener(projectId)
  set({ view: { kind: 'new', projectId, scoped: true }, drafting: null })
}

const newChatListeners = new Set<(projectId: string) => void>()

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
  if (state.workspaces[workspaceId]?.status) {
    client.request('workspace.clear_attention.request', { workspaceId }).catch(() => {})
  }
}

export function clearAttention(agentId: string): void {
  const agent = get().agents[agentId]
  client.request('clear_agent_attention', { agentId }).catch(() => {})
  if (agent?.workspaceId) {
    client.request('workspace.clear_attention.request', { workspaceId: agent.workspaceId }).catch(() => {})
  }
}

export function openAgent(agentId: string): void {
  const agent = get().agents[agentId]
  if (!agent?.workspaceId) return
  touchTimelineOrder(agentId)
  set({ view: { kind: 'workspace', workspaceId: agent.workspaceId, agentId }, drafting: null })
  void loadTimeline(agentId, { quiet: !!get().timelines[agentId] })
  if (agent.requiresAttention || get().workspaces[agent.workspaceId]?.status) clearAttention(agentId)
}

export function draftAgent(workspaceId: string): void {
  set({ view: { kind: 'workspace', workspaceId }, drafting: workspaceId })
}

export interface SendExtra {
  images?: Json[]
  attachments?: Json[]
  activeTurnBehavior?: string
  messageId?: string
}

export async function sendMessage(agentId: string, text: string, extra: SendExtra = {}): Promise<boolean> {
  const messageId = extra.messageId ?? crypto.randomUUID()
  const archived = get().agents[agentId]
  if (archived?.archived) {
    try {
      await client.request('refresh_agent_request', { agentId, restore: true })
    } catch (error) {
      failed('Could not restore the conversation')(error)
      return false
    }
    upsertAgent({ ...archived, archived: false })
  }
  patchTimeline(agentId, (t) => ({
    items: applyLive(t.items, { kind: 'user', text, messageId, at: new Date().toISOString() }),
  }))
  try {
    const body: Json = { agentId, text, messageId }
    if (extra.activeTurnBehavior) body.activeTurnBehavior = extra.activeTurnBehavior
    if (extra.images?.length) body.images = extra.images
    if (extra.attachments?.length) body.attachments = extra.attachments
    const payload = await client.request('send_agent_message_request', body)
    const agent = agentOf(payload.agent)
    if (agent) upsertAgent(agent)
    return true
  } catch (error) {
    patchTimeline(agentId, (t) => ({
      items: t.items.filter((i) => !(i.kind === 'user' && i.messageId === messageId)),
    }))
    failed('Not sent')(error)
    return false
  }
}

export function stopAgent(agentId: string): void {
  client.request('cancel_agent_request', { agentId }).catch(failed('Could not stop'))
}

export function cancelContinue(agentId: string): void {
  client.request('agent.continue.cancel.request', { agentId }).catch(failed('Could not turn it off'))
}

export async function retryRecovery(agentId: string): Promise<boolean> {
  try {
    const res = (await client.request('retry_agent_request', { agentId })) as { woken?: boolean } | null
    return res?.woken === true
  } catch {
    return false
  }
}

export function answerPermission(
  agentId: string,
  permissionId: string,
  allow: boolean,
  options: { actionId?: string; updatedInput?: Json } = {},
): void {
  const response: Json = { behavior: allow ? 'allow' : 'deny' }
  if (options.actionId) response.selectedActionId = options.actionId
  if (options.updatedInput) response.updatedInput = options.updatedInput
  if (!allow) response.message = 'Dismissed by user'
  client.send('agent_permission_response', { agentId, requestId: permissionId, response })
  const agent = get().agents[agentId]
  if (agent) upsertAgent({ ...agent, pending: agent.pending.filter((p) => p.id !== permissionId) })
}

export function snoozePermission(agentId: string, permissionId: string): void {
  const agent = get().agents[agentId]
  const pending = agent?.pending.find((p) => p.id === permissionId)
  if (!agent || pending?.autoResolveAt === undefined) return
  client.send('agent_permission_snooze', { agentId, requestId: permissionId })
  upsertAgent({
    ...agent,
    pending: agent.pending.map((p) => (p.id === permissionId ? { ...p, autoResolveAt: undefined } : p)),
  })
}

export function setAgentMode(agentId: string, modeId: string): void {
  client.request('set_agent_mode_request', { agentId, modeId }).catch(failed('Could not change the mode'))
}

export function renameAgent(agentId: string, name: string): void {
  client
    .request('update_agent_request', { agentId, name, labels: { 'aries.named': '1' } })
    .catch(failed('Could not rename'))
}

export function pinAgent(agentId: string, pinned: boolean): void {
  const agent = get().agents[agentId]
  if (agent) upsertAgent({ ...agent, pinned })
  client
    .request('update_agent_request', { agentId, labels: { 'aries.pinned': pinned ? '1' : '0' } })
    .catch(failed('Could not pin'))
}

export function muteAgent(agentId: string, muted: boolean): void {
  const agent = get().agents[agentId]
  if (agent) upsertAgent({ ...agent, muted })
  client
    .request('update_agent_request', { agentId, labels: { 'aries.muted': muted ? '1' : '0' } })
    .catch(failed('Could not change its notifications'))
}

type SidebarRow = { kind: 'conversation'; agentId: string } | { kind: 'workspace'; workspaceId: string }

let sidebarRows: () => SidebarRow[] = () => []
export function setSidebarRows(rows: () => SidebarRow[]): void {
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
  client.request('archive_agent_request', { agentId }).catch(failed('Could not archive'))
}

export function setAgentAdditionalDirectories(agentId: string, additionalDirectories: string[]): void {
  const agent = get().agents[agentId]
  const clean = [...new Set(additionalDirectories.map((d) => d.trim()).filter(Boolean))]
  if (agent) upsertAgent({ ...agent, additionalDirectories: clean.length ? clean : undefined })
  client
    .request('set_agent_additional_directories_request', { agentId, additionalDirectories: clean })
    .catch(failed('Could not update additional folders'))
}

export async function createAgent(workspaceId: string, input: NewAgent): Promise<boolean> {
  const workspace = get().workspaces[workspaceId]
  if (!workspace) return false
  try {
    const payload = await client.request(
      'create_agent_request',
      { ...agentInput(input, workspace.directory), workspaceId },
      60_000,
    )
    const agent = agentOf(payload.agent)
    if (agent) {
      upsertAgent(agent)
      seedFirstMessage(agent.id, input)
      openAgent(agent.id)
    }
    return true
  } catch (error) {
    failed('Could not start the agent')(error)
    return false
  }
}

function seedFirstMessage(agentId: string, input: NewAgent): void {
  if (get().timelines[agentId]?.items.length || !input.prompt.trim()) return
  patchTimeline(agentId, () => ({
    items: [{ kind: 'user', text: input.prompt, messageId: input.messageId, at: new Date().toISOString() }],
  }))
}

export interface NewWorkspace extends NewAgent {
  project: Project
  worktree: boolean
  branchName?: string
  baseBranch?: string
}

export function openMade(payload: Json, input: NewAgent): void {
  const workspace = workspaceOf(payload.workspace)
  if (workspace) set((s) => ({ workspaces: { ...s.workspaces, [workspace.id]: workspace } }))
  const agent = agentOf(payload.agent)
  if (agent) {
    upsertAgent(agent)
    seedFirstMessage(agent.id, input)
    openAgent(agent.id)
  } else if (workspace) {
    openWorkspace(workspace.id)
  }
}

export async function createWorkspace(input: NewWorkspace): Promise<boolean> {
  const path = input.project.rootPath
  const source: Json = input.worktree
    ? {
        kind: 'worktree',
        cwd: path,
        action: 'branch-off',
        ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
        ...(input.branchName?.trim() ? { branchName: input.branchName.trim() } : {}),
      }
    : { kind: 'directory', path }
  try {
    const payload = await client.request(
      'workspace.create.request',
      { idempotencyKey: crypto.randomUUID(), source, agent: agentInput(input, path) },
      120_000,
    )
    openMade(payload, input)
    return true
  } catch (error) {
    failed('Could not create the workspace')(error)
    return false
  }
}

export async function addProject(): Promise<void> {
  const cwd = await window.aries.pickFolder()
  if (!cwd) return
  try {
    const payload = await client.request('project.add.request', { cwd })
    const project = projectOf(payload.project)
    if (project) {
      set((s) => ({ projects: { ...s.projects, [project.id]: project } }))
      showNewWorkspace(project.id)
    }
  } catch (error) {
    failed('Could not add the project')(error)
  }
}

export function renameWorkspace(workspaceId: string, title: string): void {
  client.request('workspace.title.set.request', { workspaceId, title }).catch(failed('Could not rename'))
}

export function pinWorkspace(workspaceId: string, pinned: boolean): void {
  const workspace = get().workspaces[workspaceId]
  if (workspace) set((s) => ({ workspaces: { ...s.workspaces, [workspaceId]: { ...workspace, pinned } } }))
  client.request('workspace.pin.set.request', { workspaceId, pinned }).catch(failed('Could not pin'))
}

export function archiveWorkspace(workspaceId: string): void {
  const { view, agents } = get()
  if (view.kind === 'workspace' && view.workspaceId === workspaceId) {
    const gone = (r: SidebarRow) =>
      r.kind === 'workspace' ? r.workspaceId === workspaceId : agents[r.agentId]?.workspaceId === workspaceId
    if (!openBeside(gone)) showHome()
  }
  client.request('archive_workspace_request', { workspaceId }).catch(failed('Could not archive'))
  notify('Archived', 'info', {
    label: 'Undo',
    run: () => {
      client.request('workspace.archive.undo.request', { workspaceId }).catch(failed('Could not undo'))
    },
  })
}

export function markUnread(workspaceId: string): void {
  client.request('workspace.mark_unread.request', { workspaceId }).catch(failed('Could not mark it unread'))
}

export function recoverWorkspace(workspaceId: string): void {
  client
    .request('workspace.recovery.restore.request', { workspaceId }, 120_000)
    .then((p) => {
      if (typeof p.error === 'string' && p.error) notify(`Could not recover: ${p.error}`, 'error')
      else notify('Workspace recovered')
    })
    .catch(failed('Could not recover'))
}

export function setLabel(workspaceId: string, name: string, color: string, assigned: boolean): void {
  set((s) => {
    const w = s.workspaces[workspaceId]
    if (!w) return {}
    const labels = (w.labels ?? []).filter((l) => l !== name)
    if (assigned) labels.push(name)
    return {
      workspaces: { ...s.workspaces, [workspaceId]: { ...w, labels } },
      labelColors: s.labelColors[name] ? s.labelColors : { ...s.labelColors, [name]: color },
    }
  })
  client
    .request('workspace.label.assignment.set.request', { workspaceId, label: { name, color }, assigned })
    .then(loadLabels)
    .catch(failed('Could not label the workspace'))
}
