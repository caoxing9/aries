import { createStore, type StoreApi } from 'zustand/vanilla'
import { type ConnState, type ServiceClient, uuid } from './client'
import {
  type Agent,
  agentOf,
  agentsOf,
  type CollabBoard,
  boardOf,
  isRunning,
  isSupervisedWorker,
  type Project,
  projectOf,
  type Provider,
  providerOf,
  type Workspace,
  workspaceOf,
} from './model'
import {
  applyLive,
  applyLiveBatch,
  type Cursor,
  cutBefore,
  type Earlier,
  type LeadingTurnPrefix,
  type Item,
  itemOf,
  olderAsk,
  refreshTail,
  type TimelineTailEvent,
  withOlder,
} from './timeline'
import { attachmentNames, messagePictures, wholeTool } from './conversation'
import { type RoleMentionRef, roleMentionsOf } from './mentions'
import { type UserGroup, userGroupsOf } from './sidebar'
import { mergeTurnSubagentsSnapshot, type TurnSubagentsSnapshot, turnSubagentsSnapshotOf } from './turnSubagents'

type Json = Record<string, unknown>

export const MAX_CACHED_TIMELINES = 20

const STREAM_COALESCE_MS = 32

const BASE_SESSION_EVENTS = [
  'project.update',
  'agent_permission_request',
  'agent_permission_resolved',
  'agent_attention_required',
  'providers_snapshot_update',
  'board_update',
  'sidebar_groups_update',
  'agent.turn_subagents.update',
] as const

export interface Timeline {
  items: Item[]
  hasOlder: boolean
  startCursor?: Cursor
  endCursor?: Cursor
  earlier?: Earlier
  turnSubagents?: TurnSubagentsSnapshot
  leadingTurnKey?: string
  leadingTurnPrefix?: LeadingTurnPrefix
  gap?: boolean
  loading: boolean
  loadingOlder: boolean
  refreshing?: boolean
  error?: string
}

export interface SessionState {
  conn: ConnState
  projects: Record<string, Project>
  workspaces: Record<string, Workspace>
  agents: Record<string, Agent>
  boards: Record<string, CollabBoard>
  providers: Provider[]
  timelines: Record<string, Timeline>
  loaded: boolean
  labelColors: Record<string, string>
  sidebarGroups: UserGroup[]
}

export interface SessionStoreAdapter {
  getState: () => SessionState
  getInitialState?: () => SessionState
  setState: (partial: Partial<SessionState> | ((state: SessionState) => Partial<SessionState>)) => void
  subscribe: (listener: (state: SessionState, prevState: SessionState) => void) => () => void
}

export interface StreamScheduler {
  schedule(flush: () => void): () => void
  dispose?(): void
}

export interface SessionHooks {
  notify(message: string, tone?: 'info' | 'error'): void
  watching(agentId: string): boolean
  onAgentRemoved?(agentId: string): void
  onWorkspaceRemoved?(workspaceId: string): void
}

export interface SessionOptions {
  initial?: Partial<SessionState>
  store?: SessionStoreAdapter
  maxCachedTimelines?: number
  protectRunningTimelines?: boolean
  autoWatchSupervisedWorkers?: boolean
  extraSessionEvents?: readonly string[]
  streamScheduler?: StreamScheduler
}

export interface NewAgentChoice {
  provider: string
  model?: string
  modeId?: string
  thinkingId?: string
  features?: Record<string, unknown>
  additionalDirectories?: string[]
}

export interface NewAgent extends NewAgentChoice {
  agentRoleId?: string
  prompt: string
  images?: Json[]
  attachments?: Json[]
  messageId?: string
}

export interface NewWorkspace extends NewAgent {
  project: Project
  worktree: boolean
  branchName?: string
  baseBranch?: string
}

export interface SendExtra {
  images?: Json[]
  attachments?: Json[]
  activeTurnBehavior?: string
  messageId?: string
  roleMentions?: RoleMentionRef[]
}

type EventHandler = (payload: Json, type: string) => void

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

const SESSION_OPTION_KEYS = [
  'initial',
  'store',
  'maxCachedTimelines',
  'protectRunningTimelines',
  'autoWatchSupervisedWorkers',
  'extraSessionEvents',
  'streamScheduler',
] as const

const isSessionOptions = (value: Partial<SessionState> | SessionOptions): value is SessionOptions =>
  SESSION_OPTION_KEYS.some((key) => key in value)

const byId = <T extends { id: string }>(list: T[]): Record<string, T> => Object.fromEntries(list.map((x) => [x.id, x]))

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record
  const { [key]: _gone, ...rest } = record
  return rest
}

const emptyTimeline = (): Timeline => ({ items: [], hasOlder: false, loading: false, loadingOlder: false })

function createDefaultStreamScheduler(): StreamScheduler {
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastFlushAt = 0
  return {
    schedule(flush: () => void): () => void {
      const now = Date.now()
      if (timer === null && now - lastFlushAt >= STREAM_COALESCE_MS) {
        lastFlushAt = now
        flush()
        return () => {}
      }
      if (timer === null) {
        const wait = Math.max(4, STREAM_COALESCE_MS - (now - lastFlushAt))
        timer = setTimeout(() => {
          timer = null
          lastFlushAt = Date.now()
          flush()
        }, wait)
      }
      return () => {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
      }
    },
  }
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

export { uuid }

export function agentsOfWorkspace(agents: Record<string, Agent>, workspaceId: string): Agent[] {
  return Object.values(agents)
    .filter((a) => a.workspaceId === workspaceId && !a.archived && !isSupervisedWorker(a))
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
}

export function evictTimelines(
  timelines: Record<string, Timeline>,
  agents: Record<string, Agent>,
  order: Set<string>,
  protectedIds: Set<string>,
  max = MAX_CACHED_TIMELINES,
  protectRunning = true,
): Record<string, Timeline> {
  const keys = Object.keys(timelines)
  if (keys.length <= max) return timelines
  for (const id of keys) {
    if (!order.has(id)) order.add(id)
  }
  let remaining = keys.length
  let next: Record<string, Timeline> | null = null
  for (const id of [...order]) {
    if (remaining <= max) break
    if (!(id in timelines)) {
      order.delete(id)
      continue
    }
    if (protectedIds.has(id)) continue
    if (protectRunning && agents[id] && isRunning(agents[id])) continue
    if (!next) next = { ...timelines }
    delete next[id]
    order.delete(id)
    remaining -= 1
  }
  return next ?? timelines
}

export function keepUnconfirmed(shown: Item[], record: Item[]): Item[] {
  const last = shown[shown.length - 1]
  if (last?.kind !== 'user' || !last.messageId) return record
  const known = record.some(
    (i) =>
      i.kind === 'user' &&
      (i.messageId !== undefined || last.messageId !== undefined
        ? i.messageId === last.messageId
        : i.text === last.text),
  )
  return known ? record : [...record, last]
}

export const emptySession = (): SessionState => ({
  conn: { status: 'connecting', attempt: 0 },
  projects: {},
  workspaces: {},
  agents: {},
  boards: {},
  providers: [],
  timelines: {},
  loaded: false,
  labelColors: {},
  sidebarGroups: [],
})

export type Session = ReturnType<typeof createSession>

export function agentInput(input: NewAgent, cwd: string): Json {
  const config: Json = { provider: input.provider, cwd }
  if (input.agentRoleId) config.agentRoleId = input.agentRoleId
  if (input.model) config.model = input.model
  if (input.modeId) config.modeId = input.modeId
  if (input.thinkingId) config.thinkingOptionId = input.thinkingId
  if (input.features && Object.keys(input.features).length) config.featureValues = input.features
  if (input.additionalDirectories?.length) config.additionalDirectories = input.additionalDirectories
  const agent: Json = { config, labels: {} }
  if (input.images?.length) agent.images = input.images
  if (input.attachments?.length) agent.attachments = input.attachments
  if (input.prompt.trim()) {
    agent.initialPrompt = input.prompt
    agent.clientMessageId = input.messageId ?? uuid()
  }
  return agent
}

export function createSession(
  client: ServiceClient,
  hooks: SessionHooks,
  initialOrOptions: Partial<SessionState> | SessionOptions = {},
) {
  const options: SessionOptions = isSessionOptions(initialOrOptions) ? initialOrOptions : { initial: initialOrOptions }
  const initial = options.initial ?? {}
  const maxCachedTimelines = options.maxCachedTimelines ?? MAX_CACHED_TIMELINES
  const protectRunningTimelines = options.protectRunningTimelines ?? false
  const autoWatchSupervisedWorkers = options.autoWatchSupervisedWorkers ?? false
  const streamScheduler = options.streamScheduler ?? createDefaultStreamScheduler()
  const sessionEvents = options.extraSessionEvents?.length
    ? [...new Set([...BASE_SESSION_EVENTS, ...options.extraSessionEvents])]
    : [...BASE_SESSION_EVENTS]

  const store: StoreApi<SessionState> = options.store
    ? (() => {
        if (options.initial) options.store.setState(options.initial)
        const initialSnapshot = options.store.getState()
        return {
          getState: options.store.getState,
          getInitialState: options.store.getInitialState ?? (() => initialSnapshot),
          setState: options.store.setState as StoreApi<SessionState>['setState'],
          subscribe: options.store.subscribe,
        }
      })()
    : createStore<SessionState>(() => ({ ...emptySession(), ...initial }))

  const set = store.setState
  const get = store.getState
  const failed = (what: string) => (error: unknown) => hooks.notify(`${what}: ${(error as Error).message}`, 'error')
  const requestBool = (type: string, body: Json, label: string): Promise<boolean> =>
    client
      .request(type, body)
      .then(() => true)
      .catch((error) => {
        failed(label)(error)
        return false
      })

  const pendingStream = new Map<string, PendingStreamBuffer>()
  const watchCounts = new Map<string, number>()
  const peekCounts = new Map<string, number>()
  const timelineOrder = new Set<string>(Object.keys(get().timelines))
  const timelineTailRequests = new Map<string, number>()
  const timelineTailEvents = new Map<string, { request: number; events: TimelineTailEvent[] }>()
  const pendingTurnSubagents = new Map<string, TurnSubagentsSnapshot>()
  let nextTimelineTailRequest = 0
  let lastSubscribedKey: string | null = null
  let cancelScheduledFlush: (() => void) | null = null

  const isAutoWatched = (agentId: string): boolean => {
    if (!autoWatchSupervisedWorkers) return false
    const agent = get().agents[agentId]
    return !!agent && !agent.archived && isSupervisedWorker(agent) && isRunning(agent)
  }

  const isActiveTimeline = (agentId: string): boolean =>
    watchCounts.has(agentId) || peekCounts.has(agentId) || hooks.watching(agentId)

  const isSubscribedTimeline = (agentId: string): boolean => isActiveTimeline(agentId) || isAutoWatched(agentId)

  const touchTimeline = (agentId: string): void => {
    timelineOrder.delete(agentId)
    timelineOrder.add(agentId)
  }

  function cancelStreamFlush(): void {
    const cancel = cancelScheduledFlush
    cancelScheduledFlush = null
    cancel?.()
  }

  function pruneTimelines(
    timelines: Record<string, Timeline>,
    agents: Record<string, Agent>,
  ): Record<string, Timeline> {
    const keys = Object.keys(timelines)
    if (keys.length <= maxCachedTimelines) return timelines
    const keep = new Set<string>([...watchCounts.keys(), ...peekCounts.keys()])
    for (const id of keys) {
      if (hooks.watching(id)) keep.add(id)
    }
    if (protectRunningTimelines) {
      for (const id of pendingStream.keys()) keep.add(id)
    }
    const next = evictTimelines(timelines, agents, timelineOrder, keep, maxCachedTimelines, protectRunningTimelines)
    if (next !== timelines) {
      for (const id of keys) {
        if (!(id in next)) pendingStream.delete(id)
      }
    }
    return next
  }

  function evictCachedTimelines(): void {
    const { timelines, agents } = get()
    const pruned = pruneTimelines(timelines, agents)
    if (pruned !== timelines) set({ timelines: pruned })
  }

  const subscribedIds = (extra?: string): string[] => {
    const ids = new Set<string>([...watchCounts.keys(), ...peekCounts.keys()])
    if (extra && hooks.watching(extra)) ids.add(extra)
    if (autoWatchSupervisedWorkers) {
      for (const agent of Object.values(get().agents)) {
        if (!agent.archived && isSupervisedWorker(agent) && isRunning(agent)) ids.add(agent.id)
      }
    }
    return [...ids]
  }

  function syncSubscription(extra?: string, force = false): Promise<void> {
    const ids = subscribedIds(extra)
    const key = [...ids].sort().join('\0')
    if (!force && key === lastSubscribedKey) return Promise.resolve()
    if (client.state.status !== 'open') {
      lastSubscribedKey = null
      return Promise.resolve()
    }
    lastSubscribedKey = key
    return client
      .request('agent.timeline.set_subscription.request', { agentIds: ids })
      .then(() => {})
      .catch(() => {
        if (lastSubscribedKey === key) lastSubscribedKey = null
      })
  }

  function currentTimeline(agentId: string): Timeline | undefined {
    const base = get().timelines[agentId]
    const buf = pendingStream.get(agentId)
    return buf ? materializeTimeline(base ?? emptyTimeline(), buf) : base
  }

  function bufferStreamItem(agentId: string, item: Item, payload: Json): boolean {
    const existing = get().timelines[agentId]
    let buf = pendingStream.get(agentId)
    if (!buf) {
      if (!existing && !isSubscribedTimeline(agentId)) return false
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

    pendingStream.set(agentId, buf)
    return true
  }

  function flushStream(onlyAgentId?: string): void {
    if (onlyAgentId !== undefined) {
      const queued = pendingStream.get(onlyAgentId)
      if (!queued) return
      pendingStream.delete(onlyAgentId)
      if (pendingStream.size === 0) cancelStreamFlush()
      touchTimeline(onlyAgentId)
      set((s) => {
        const base = s.timelines[onlyAgentId] ?? emptyTimeline()
        const next = materializeTimeline(base, queued)
        return { timelines: pruneTimelines({ ...s.timelines, [onlyAgentId]: next }, s.agents) }
      })
      return
    }
    if (pendingStream.size === 0) return
    cancelStreamFlush()
    const batch = [...pendingStream.entries()]
    pendingStream.clear()
    set((s) => {
      const next = { ...s.timelines }
      for (const [id, queued] of batch) {
        touchTimeline(id)
        next[id] = materializeTimeline(s.timelines[id] ?? emptyTimeline(), queued)
      }
      return { timelines: pruneTimelines(next, s.agents) }
    })
  }

  function scheduleStreamFlush(): void {
    if (cancelScheduledFlush || pendingStream.size === 0) return
    let settled = false
    const cancel = streamScheduler.schedule(() => {
      settled = true
      cancelScheduledFlush = null
      flushStream()
    })
    if (!settled) cancelScheduledFlush = cancel
  }

  function patchTimeline(agentId: string, patch: (t: Timeline) => Partial<Timeline>): void {
    const queued = pendingStream.get(agentId)
    if (queued) {
      pendingStream.delete(agentId)
      if (pendingStream.size === 0) cancelStreamFlush()
    }
    touchTimeline(agentId)
    set((s) => {
      const base = s.timelines[agentId] ?? emptyTimeline()
      const current = queued ? materializeTimeline(base, queued) : base
      const updated = { ...s.timelines, [agentId]: { ...current, ...patch(current) } }
      return { timelines: pruneTimelines(updated, s.agents) }
    })
  }

  function seedFirstMessage(agentId: string, input: Pick<NewAgent, 'prompt' | 'messageId'>): void {
    if (get().timelines[agentId]?.items.length || !input.prompt.trim()) return
    patchTimeline(agentId, () => ({
      items: [{ kind: 'user', text: input.prompt, messageId: input.messageId, at: new Date().toISOString() }],
    }))
  }

  const upsertProject = (project: Project): void => set((s) => ({ projects: { ...s.projects, [project.id]: project } }))
  const removeProject = (projectId: string): void =>
    set((s) => (projectId in s.projects ? { projects: withoutKey(s.projects, projectId) } : s))
  const upsertWorkspace = (workspace: Workspace): void =>
    set((s) => ({ workspaces: { ...s.workspaces, [workspace.id]: workspace } }))
  const removeWorkspace = (workspaceId: string): void => {
    set((s) => (workspaceId in s.workspaces ? { workspaces: withoutKey(s.workspaces, workspaceId) } : s))
    hooks.onWorkspaceRemoved?.(workspaceId)
  }
  const upsertBoard = (board: CollabBoard): void => set((s) => ({ boards: { ...s.boards, [board.id]: board } }))
  const removeBoard = (id: string): void => set((s) => (id in s.boards ? { boards: withoutKey(s.boards, id) } : s))

  function upsertAgent(agent: Agent): void {
    const prev = get().agents[agent.id]
    if (!prev || prev.status !== agent.status) flushStream(agent.id)
    set((s) => {
      const agents = { ...s.agents, [agent.id]: agent }
      if (agent.archived && isSupervisedWorker(agent) && !isActiveTimeline(agent.id) && s.timelines[agent.id]) {
        timelineOrder.delete(agent.id)
        pendingStream.delete(agent.id)
        return { agents, timelines: withoutKey(s.timelines, agent.id) }
      }
      return { agents }
    })
    if (autoWatchSupervisedWorkers && isSupervisedWorker(agent)) {
      const runningChanged = !prev || isRunning(prev) !== isRunning(agent) || prev.archived !== agent.archived
      if (runningChanged) {
        void syncSubscription()
        if (!agent.archived && isRunning(agent) && !get().timelines[agent.id]) {
          void loadTimeline(agent.id, { quiet: true })
        }
      }
    }
  }

  function removeAgent(id: string): void {
    pendingStream.delete(id)
    if (pendingStream.size === 0) cancelStreamFlush()
    timelineOrder.delete(id)
    timelineTailRequests.delete(id)
    timelineTailEvents.delete(id)
    pendingTurnSubagents.delete(id)
    set((s) => ({
      agents: withoutKey(s.agents, id),
      boards: withoutKey(s.boards, id),
      timelines: withoutKey(s.timelines, id),
    }))
    void syncSubscription()
    hooks.onAgentRemoved?.(id)
  }

  function resetState(nextInitial: Partial<SessionState> = {}): void {
    cancelStreamFlush()
    pendingStream.clear()
    timelineOrder.clear()
    for (const id of Object.keys(nextInitial.timelines ?? {})) timelineOrder.add(id)
    timelineTailRequests.clear()
    timelineTailEvents.clear()
    pendingTurnSubagents.clear()
    lastSubscribedKey = null
    set({ ...emptySession(), ...nextInitial })
  }

  const eventHandlers = new Map<string, Set<EventHandler>>()
  const connectedHandlers = new Set<() => void>()

  function onServiceEvent(type: string, handler: EventHandler): () => void {
    const handlers = eventHandlers.get(type) ?? new Set()
    handlers.add(handler)
    eventHandlers.set(type, handlers)
    return () => {
      handlers.delete(handler)
    }
  }

  function onConnected(handler: () => void): () => void {
    connectedHandlers.add(handler)
    if (client.state.status === 'open') handler()
    return () => {
      connectedHandlers.delete(handler)
    }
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

  function start(): void {
    if (started) return
    started = true
    client.onState((conn) => {
      if (conn.status !== 'open') lastSubscribedKey = null
      set(conn.status === 'open' ? { conn } : { conn, loaded: false })
      if (conn.status === 'open') void sync()
    })
    client.onEvent((type, payload) => {
      onEvent(type, payload)
      emit(type, payload)
    })
    client.start()
  }

  const setBoards = (payload: Json): void => {
    const list = Array.isArray(payload.boards) ? payload.boards : []
    set({ boards: byId(list.map(boardOf).filter((b): b is CollabBoard => !!b)) })
  }

  const loadBoards = (): void => {
    client
      .request('agent.board.list.request', {})
      .then(setBoards)
      .catch(() => {})
  }

  async function sync(): Promise<void> {
    lastSubscribedKey = null
    for (const handler of connectedHandlers) {
      try {
        handler()
      } catch (error) {
        console.error('connected handler failed', error)
      }
    }
    const refreshIds = new Set<string>(watchCounts.keys())
    for (const agentId of Object.keys(get().timelines)) {
      if (hooks.watching(agentId)) refreshIds.add(agentId)
    }
    const subIds = [...new Set([...refreshIds, ...peekCounts.keys()])]
    if (subIds.length > 0) {
      const key = [...subIds].sort().join('\0')
      lastSubscribedKey = key
      client.request('agent.timeline.set_subscription.request', { agentIds: subIds }).catch(() => {
        if (lastSubscribedKey === key) lastSubscribedKey = null
      })
    }
    for (const agentId of refreshIds) {
      const existing = get().timelines[agentId]
      const kept = !!existing
      void loadTimeline(agentId, { quiet: kept, refreshing: kept && !existing.loading })
    }
    for (const agentId of peekCounts.keys()) {
      if (!refreshIds.has(agentId)) void loadTimeline(agentId, { quiet: true })
    }
    client.request('session.events.set_subscription.request', { events: sessionEvents }).catch(() => {})
    const openedAs = client.state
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
        if (autoWatchSupervisedWorkers) {
          void syncSubscription()
          for (const a of loaded) {
            if (!a.archived && isSupervisedWorker(a) && isRunning(a) && !get().timelines[a.id]) {
              void loadTimeline(a.id, { quiet: true })
            }
          }
        }
      }),
      client.request('get_providers_snapshot_request').then(setProviders),
      client
        .request('agent.board.list.request')
        .then(setBoards)
        .catch(() => {}),
    ])
      .catch((error) => {
        if (client.state === openedAs) failed('Could not load')(error)
      })
      .finally(() => client.state.status === 'open' && set({ loaded: true }))
    loadLabels()
    loadSidebarGroups()
  }

  function loadSidebarGroups(): void {
    client
      .request('sidebar.group.list.request')
      .then((p) => set({ sidebarGroups: userGroupsOf(p) }))
      .catch(() => {})
  }

  function saveSidebarGroups(groups: UserGroup[]): void {
    set({ sidebarGroups: groups })
    client
      .request('sidebar.group.set.request', { groups })
      .then((p) => set({ sidebarGroups: userGroupsOf(p) }))
      .catch((error) => {
        loadSidebarGroups()
        failed('Could not save the groups')(error)
      })
  }

  function setAgentGroup(agentId: string, groupId: string | null): void {
    const agent = get().agents[agentId]
    if (agent) {
      const { group: _old, ...rest } = agent
      upsertAgent(groupId ? { ...rest, group: groupId } : rest)
    }
    client
      .request('update_agent_request', { agentId, labels: { 'aries.group': groupId ?? '' } })
      .catch(failed('Could not move the conversation'))
  }

  function addGroupWith(name: string, agentId: string): void {
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    saveSidebarGroups([...get().sidebarGroups, { id, name }])
    setAgentGroup(agentId, id)
  }

  function loadLabels(): void {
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
          if (project) upsertProject(project)
        } else if (payload.kind === 'remove' && typeof payload.projectId === 'string') {
          removeProject(payload.projectId)
        }
        return
      }
      case 'workspace_update': {
        if (payload.kind === 'upsert') {
          const workspace = workspaceOf(payload.workspace)
          if (workspace) upsertWorkspace(workspace)
        } else if (payload.kind === 'remove' && typeof payload.id === 'string') {
          removeWorkspace(payload.id)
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
            if (bufferStreamItem(agentId, item, payload)) scheduleStreamFlush()
            return
          }
          case 'turn_completed':
          case 'turn_failed':
          case 'turn_canceled':
            flushStream(agentId)
            if (hooks.watching(agentId) || watchCounts.has(agentId) || isAutoWatched(agentId)) {
              void loadTimeline(agentId, { quiet: true })
              if (hooks.watching(agentId)) clearAttention(agentId)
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
          flushStream(agentId)
          if (hooks.watching(agentId) || watchCounts.has(agentId) || isAutoWatched(agentId)) {
            void loadTimeline(agentId, { quiet: true })
          }
        }
        return
      case 'agent.turn_subagents.update': {
        const snapshot = turnSubagentsSnapshotOf(payload)
        if (!snapshot) return
        const parentId = snapshot.parentAgentId
        if (parentId in get().timelines) {
          set((s) => {
            const cur = s.timelines[parentId]
            if (!cur) return s
            const turnSubagents = mergeTurnSubagentsSnapshot(cur.turnSubagents, snapshot, 'replace')
            if (turnSubagents === cur.turnSubagents) return s
            return { timelines: { ...s.timelines, [parentId]: { ...cur, turnSubagents } } }
          })
        } else if (timelineTailEvents.has(parentId)) {
          const merged = mergeTurnSubagentsSnapshot(pendingTurnSubagents.get(parentId), snapshot, 'replace')
          if (merged) pendingTurnSubagents.set(parentId, merged)
        }
        return
      }
      case 'agent_permission_request':
      case 'agent_permission_resolved':
      case 'agent_attention_required':
        if (agentId) refetchAgent(agentId)
        return
    }
  }

  const cutTimeline = (agentId: string, messageId: string): void => {
    pendingTurnSubagents.delete(agentId)
    patchTimeline(agentId, (t) => ({
      items: cutBefore(t.items, messageId),
      turnSubagents: undefined,
      leadingTurnKey: undefined,
      leadingTurnPrefix: undefined,
    }))
  }

  const askTimeline = (agentId: string, body: Json) =>
    client.request('fetch_agent_timeline_request', { agentId, ...body, brief: true, projection: 'projected' })

  async function loadTimeline(agentId: string, { quiet = false, refreshing = false } = {}): Promise<void> {
    const request = ++nextTimelineTailRequest
    timelineTailRequests.set(agentId, request)
    timelineTailEvents.set(agentId, { request, events: [] })
    touchTimeline(agentId)
    if (!quiet) patchTimeline(agentId, () => ({ loading: true, error: undefined }))
    else if (refreshing && get().timelines[agentId]) patchTimeline(agentId, () => ({ refreshing: true }))
    try {
      const [fresh] = await Promise.all([
        refreshTail({
          ask: (body) => askTimeline(agentId, body),
          current: () => currentTimeline(agentId),
          events: () => timelineTailEvents.get(agentId)?.events ?? [],
          stale: () => timelineTailRequests.get(agentId) !== request,
          keepUnconfirmed,
        }),
        syncSubscription(agentId),
      ])
      if (!fresh || timelineTailRequests.get(agentId) !== request) return
      timelineTailEvents.delete(agentId)
      const pushed = pendingTurnSubagents.get(agentId)
      pendingTurnSubagents.delete(agentId)
      patchTimeline(agentId, (t) => {
        const sameStart =
          !!t.startCursor &&
          !!fresh.timeline.startCursor &&
          t.startCursor.epoch === fresh.timeline.startCursor.epoch &&
          t.startCursor.seq === fresh.timeline.startCursor.seq
        const freshEpoch = fresh.timeline.endCursor?.epoch ?? fresh.timeline.startCursor?.epoch
        const baseTurnSubagents =
          freshEpoch && t.turnSubagents && t.turnSubagents.epoch !== freshEpoch ? undefined : t.turnSubagents
        const withFresh = mergeTurnSubagentsSnapshot(
          baseTurnSubagents,
          fresh.timeline.turnSubagents,
          sameStart ? 'page' : 'replace',
        )
        const validPushed = freshEpoch && pushed && pushed.epoch !== freshEpoch ? undefined : pushed
        const turnSubagents = mergeTurnSubagentsSnapshot(withFresh, validPushed, 'replace')
        return {
          ...fresh.timeline,
          turnSubagents,
          leadingTurnKey: fresh.timeline.leadingTurnKey,
          leadingTurnPrefix: fresh.timeline.leadingTurnPrefix,
          hasOlder: fresh.timeline.hasOlder === true,
          loading: false,
          refreshing: false,
          error: undefined,
        }
      })
      const agent = agentOf(fresh.payload.agent)
      if (agent) upsertAgent(agent)
    } catch (error) {
      if (timelineTailRequests.get(agentId) !== request) return
      timelineTailEvents.delete(agentId)
      pendingTurnSubagents.delete(agentId)
      patchTimeline(agentId, () => ({ loading: false, refreshing: false, error: (error as Error).message }))
    }
  }

  function watchTimeline(agentId: string): () => void {
    const prev = watchCounts.get(agentId) ?? 0
    watchCounts.set(agentId, prev + 1)
    touchTimeline(agentId)
    if (prev === 0 && !peekCounts.has(agentId)) void syncSubscription()
    let released = false
    return () => {
      if (released) return
      released = true
      unwatchTimeline(agentId)
    }
  }

  function unwatchTimeline(agentId: string): void {
    const cur = watchCounts.get(agentId) ?? 0
    if (cur <= 0) return
    if (cur === 1) {
      watchCounts.delete(agentId)
      if (!peekCounts.has(agentId)) void syncSubscription()
      evictCachedTimelines()
    } else {
      watchCounts.set(agentId, cur - 1)
    }
  }

  function createWatchSlot(): (agentId: string | null) => void {
    let current: string | null = null
    return (next) => {
      if (next === current) return
      const prev = current
      current = next
      let subscriptionChanged = false
      let shouldEvict = false
      if (next) {
        const count = watchCounts.get(next) ?? 0
        watchCounts.set(next, count + 1)
        touchTimeline(next)
        if (count === 0 && !peekCounts.has(next)) subscriptionChanged = true
      }
      if (prev) {
        const count = watchCounts.get(prev) ?? 0
        if (count === 1) {
          watchCounts.delete(prev)
          if (!peekCounts.has(prev)) subscriptionChanged = true
          shouldEvict = true
        } else if (count > 1) {
          watchCounts.set(prev, count - 1)
        }
      }
      if (subscriptionChanged) void syncSubscription()
      if (shouldEvict) evictCachedTimelines()
    }
  }

  function peekTimeline(agentId: string): () => void {
    const prev = peekCounts.get(agentId) ?? 0
    peekCounts.set(agentId, prev + 1)
    touchTimeline(agentId)
    if (prev === 0 && (!watchCounts.has(agentId) || !get().timelines[agentId])) {
      void loadTimeline(agentId, { quiet: true })
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const cur = peekCounts.get(agentId) ?? 0
      if (cur <= 1) {
        peekCounts.delete(agentId)
        if (!watchCounts.has(agentId)) void syncSubscription()
        evictCachedTimelines()
      } else {
        peekCounts.set(agentId, cur - 1)
      }
    }
  }

  async function loadOlder(agentId: string): Promise<void> {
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

  const clearWorkspaceAttention = (workspaceId: string): void => {
    client.request('workspace.clear_attention.request', { workspaceId }).catch(() => {})
  }

  function clearAttention(agentId: string): void {
    const agent = get().agents[agentId]
    client.request('clear_agent_attention', { agentId }).catch(() => {})
    if (agent?.workspaceId) clearWorkspaceAttention(agent.workspaceId)
  }

  function openAgent(agentId: string): void {
    const agent = get().agents[agentId]
    const kept = !!get().timelines[agentId]
    void loadTimeline(agentId, { quiet: kept, refreshing: kept })
    if (agent && (agent.requiresAttention || (agent.workspaceId && get().workspaces[agent.workspaceId]?.status)))
      clearAttention(agentId)
  }

  async function sendMessage(agentId: string, text: string, extra: SendExtra = {}): Promise<boolean> {
    const messageId = extra.messageId ?? uuid()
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
    const optimistic: Item = { kind: 'user', text, messageId, at: new Date().toISOString(), optimistic: true }
    patchTimeline(agentId, (t) => ({
      items: t.items.some((item) => item.kind === 'user' && item.messageId === messageId)
        ? t.items
        : applyLive(t.items, optimistic),
    }))
    try {
      const body: Json = { agentId, text, messageId }
      const roles =
        extra.roleMentions ?? roleMentionsOf(text, get().providers, attachmentNames(extra.images, extra.attachments))
      if (roles.length) body.roleMentions = roles
      if (extra.activeTurnBehavior) body.activeTurnBehavior = extra.activeTurnBehavior
      if (extra.images?.length) body.images = extra.images
      if (extra.attachments?.length) body.attachments = extra.attachments
      const payload = await client.request('send_agent_message_request', body)
      const agent = agentOf(payload.agent)
      if (agent) upsertAgent(agent)
      return true
    } catch (error) {
      patchTimeline(agentId, (t) => ({ items: t.items.filter((item) => item !== optimistic) }))
      failed('Not sent')(error)
      return false
    }
  }

  const stopAgent = (agentId: string): void => {
    client.request('cancel_agent_request', { agentId }).catch(failed('Could not stop'))
  }

  const cancelContinue = (agentId: string): void => {
    client.request('agent.continue.cancel.request', { agentId }).catch(failed('Could not turn it off'))
  }

  async function retryRecovery(agentId: string): Promise<boolean> {
    try {
      const res = (await client.request('retry_agent_request', { agentId })) as { woken?: boolean } | null
      return res?.woken === true
    } catch {
      return false
    }
  }

  function answerPermission(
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

  function snoozePermission(agentId: string, permissionId: string): void {
    const agent = get().agents[agentId]
    const pending = agent?.pending.find((p) => p.id === permissionId)
    if (!agent || pending?.autoResolveAt === undefined) return
    client.send('agent_permission_snooze', { agentId, requestId: permissionId })
    upsertAgent({
      ...agent,
      pending: agent.pending.map((p) => (p.id === permissionId ? { ...p, autoResolveAt: undefined } : p)),
    })
  }

  const setAgentModel = (agentId: string, modelId: string) =>
    client.request('set_agent_model_request', { agentId, modelId }).catch(failed('Could not change the model'))
  const setAgentMode = (agentId: string, modeId: string) =>
    client.request('set_agent_mode_request', { agentId, modeId }).catch(failed('Could not change the mode'))
  const setAgentThinking = (agentId: string, thinkingOptionId: string) =>
    client
      .request('set_agent_thinking_request', { agentId, thinkingOptionId })
      .catch(failed('Could not change the thinking level'))

  function setAgentAdditionalDirectories(agentId: string, additionalDirectories: string[]): void {
    const agent = get().agents[agentId]
    const clean = [...new Set(additionalDirectories.map((d) => d.trim()).filter(Boolean))]
    if (agent) upsertAgent({ ...agent, additionalDirectories: clean.length ? clean : undefined })
    client
      .request('set_agent_additional_directories_request', { agentId, additionalDirectories: clean })
      .catch(failed('Could not update additional folders'))
  }

  const freshenModels = (): void => {
    client.request('provider.models.freshen.request').catch(() => {})
  }

  const handoffAgent = (agentId: string, provider: string, model?: string): Promise<boolean> =>
    client
      .request('agent.handoff.request', { agentId, provider, ...(model ? { model } : {}), mode: 'in_place' }, 60_000)
      .then((payload) => {
        const updated = agentOf(payload.agent)
        if (updated) upsertAgent(updated)
        void loadTimeline(agentId, { quiet: true })
        return true
      })
      .catch((error) => {
        failed('Could not hand off')(error)
        return false
      })

  const renameAgent = (agentId: string, name: string) =>
    client
      .request('update_agent_request', { agentId, name, labels: { 'aries.named': '1' } })
      .catch(failed('Could not rename'))

  function pinAgent(agentId: string, pinned: boolean): void {
    const agent = get().agents[agentId]
    if (agent) upsertAgent({ ...agent, pinned })
    client
      .request('update_agent_request', { agentId, labels: { 'aries.pinned': pinned ? '1' : '0' } })
      .catch(failed('Could not pin'))
  }

  function muteAgent(agentId: string, muted: boolean): void {
    const agent = get().agents[agentId]
    if (agent) upsertAgent({ ...agent, muted })
    client
      .request('update_agent_request', { agentId, labels: { 'aries.muted': muted ? '1' : '0' } })
      .catch(failed('Could not change its notifications'))
  }

  const archiveAgent = (agentId: string): Promise<boolean> =>
    requestBool('archive_agent_request', { agentId }, 'Could not archive')

  async function createAgent(workspaceId: string, input: NewAgent): Promise<string | null> {
    const workspace = get().workspaces[workspaceId]
    if (!workspace) return null
    try {
      const payload = await client.request(
        'create_agent_request',
        { ...agentInput(input, workspace.directory), workspaceId },
        60_000,
      )
      const agent = agentOf(payload.agent)
      if (!agent) return null
      upsertAgent(agent)
      return agent.id
    } catch (error) {
      failed('Could not start the agent')(error)
      return null
    }
  }

  async function createWorkspace(input: NewWorkspace): Promise<Json | null> {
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
        { idempotencyKey: uuid(), source, agent: agentInput(input, path) },
        120_000,
      )
      const workspace = workspaceOf(payload.workspace)
      if (workspace) upsertWorkspace(workspace)
      const agent = agentOf(payload.agent)
      if (agent) upsertAgent(agent)
      return payload
    } catch (error) {
      failed('Could not create the workspace')(error)
      return null
    }
  }

  async function addProject(cwd: string): Promise<Project | null> {
    try {
      const payload = await client.request('project.add.request', { cwd })
      const project = projectOf(payload.project)
      if (project) upsertProject(project)
      return project ?? null
    } catch (error) {
      failed('Could not add the project')(error)
      return null
    }
  }

  const renameWorkspace = (workspaceId: string, title: string): void => {
    client.request('workspace.title.set.request', { workspaceId, title }).catch(failed('Could not rename'))
  }

  function pinWorkspace(workspaceId: string, pinned: boolean): void {
    const workspace = get().workspaces[workspaceId]
    if (workspace) upsertWorkspace({ ...workspace, pinned })
    client.request('workspace.pin.set.request', { workspaceId, pinned }).catch(failed('Could not pin'))
  }

  const archiveWorkspace = (workspaceId: string): Promise<boolean> =>
    requestBool('archive_workspace_request', { workspaceId }, 'Could not archive')

  const undoArchiveWorkspace = (workspaceId: string): Promise<boolean> =>
    requestBool('workspace.archive.undo.request', { workspaceId }, 'Could not undo')

  const markUnread = (workspaceId: string): void => {
    client.request('workspace.mark_unread.request', { workspaceId }).catch(failed('Could not mark it unread'))
  }

  function recoverWorkspace(workspaceId: string): void {
    client
      .request('workspace.recovery.restore.request', { workspaceId }, 120_000)
      .then((p) => {
        if (typeof p.error === 'string' && p.error) hooks.notify(`Could not recover: ${p.error}`, 'error')
        else hooks.notify('Workspace recovered')
      })
      .catch(failed('Could not recover'))
  }

  function setLabel(workspaceId: string, name: string, color: string, assigned: boolean): void {
    set((s) => {
      const w = s.workspaces[workspaceId]
      if (!w) return s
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

  return {
    store,
    client,
    messagePictures: (agentId: string, messageId: string | undefined, text?: string) =>
      messagePictures(client, agentId, messageId, text),
    wholeTool: (agentId: string, tool: Extract<Item, { kind: 'tool' }>) => wholeTool(client, agentId, tool),
    start,
    flushStream,
    bufferStreamItem,
    scheduleStreamFlush,
    resetState,
    stop: () => {
      flushStream()
      cancelStreamFlush()
      streamScheduler.dispose?.()
      lastSubscribedKey = null
      client.stop()
    },
    onServiceEvent,
    onConnected,
    watchTimeline,
    unwatchTimeline,
    createWatchSlot,
    loadTimeline,
    peekTimeline,
    cutTimeline,
    loadOlder,
    openAgent,
    clearAttention,
    clearWorkspaceAttention,
    upsertProject,
    removeProject,
    upsertWorkspace,
    upsertAgent,
    removeAgent,
    upsertBoard,
    loadBoards,
    loadLabels,
    loadSidebarGroups,
    seedFirstMessage,
    sendMessage,
    stopAgent,
    cancelContinue,
    retryRecovery,
    answerPermission,
    snoozePermission,
    setAgentModel,
    setAgentMode,
    setAgentThinking,
    setAgentAdditionalDirectories,
    freshenModels,
    handoffAgent,
    renameAgent,
    pinAgent,
    muteAgent,
    saveSidebarGroups,
    setAgentGroup,
    addGroupWith,
    archiveAgent,
    createAgent,
    createWorkspace,
    addProject,
    renameWorkspace,
    pinWorkspace,
    archiveWorkspace,
    undoArchiveWorkspace,
    markUnread,
    recoverWorkspace,
    setLabel,
  }
}
