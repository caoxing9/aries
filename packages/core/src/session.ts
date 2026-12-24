// A session with a service: its lists (projects, workspaces, agents,
// providers) and the conversations open, kept live from its events, and
// what changes them. Framework-free (`zustand/vanilla`): each app reads
// the store with its own hooks and tells the session what only it knows
// (whether a conversation is in front of the person, how to say a notice).

import { createStore, type StoreApi } from 'zustand/vanilla'
import type { ConnState, ServiceClient } from './client'
import {
  type Agent,
  agentOf,
  agentsOf,
  type CollabBoard,
  boardOf,
  type Project,
  projectOf,
  type Provider,
  providerOf,
  type Workspace,
  workspaceOf,
} from './model'
import {
  applyLive,
  type Cursor,
  cutBefore,
  type Item,
  itemOf,
  joinLive,
  mergeTimelineTail,
  pageOf,
  type TimelineTailEvent,
} from './timeline'
import { messagePictures } from './conversation'
import { type UserGroup, userGroupsOf } from './sidebar'

type Json = Record<string, unknown>

/** A page of history at a time: older ones load as the conversation scrolls up. */
const TIMELINE_PAGE = 200
/** Maximum cached timelines kept in memory when conversations are not actively watched or peeked. */
export const MAX_CACHED_TIMELINES = 20

export interface Timeline {
  items: Item[]
  hasOlder: boolean
  startCursor?: Cursor
  // Where the rows end in the service's stream: live events at or before it are already in them.
  endCursor?: Cursor
  loading: boolean
  loadingOlder: boolean
  /** Rows kept from before (the last visit, the phone's cache) on screen while the latest ones are fetched. */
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
  /** The lists have come since the last (re)connect. */
  loaded: boolean
  /** Workspace labels' colours, by name. */
  labelColors: Record<string, string>
  /** The sidebar's groups the user made (a customer, a matter), in order; a conversation is in one by its `group`. */
  sidebarGroups: UserGroup[]
}

/** What a session asks of its app. */
export interface SessionHooks {
  /** Says something to the person (`message` in English; the app translates it, as `tn` does). */
  notify(message: string, tone?: 'info' | 'error'): void
  /** Whether the conversation `agentId` is in front of the person now (its timeline is kept fresh, its attention cleared). */
  watching(agentId: string): boolean
}

/** What an agent not started yet runs on. */
export interface NewAgentChoice {
  provider: string
  model?: string
  modeId?: string
  thinkingId?: string
  /** Its switches and choices (`featureValues`), by feature id. */
  features?: Record<string, unknown>
}

export interface NewAgent extends NewAgentChoice {
  prompt: string
  /** Pictures sent with the first message (`{data, mimeType, name}`). */
  images?: Json[]
  /** Files on the service (`file.upload.response`'s `file`). */
  attachments?: Json[]
  /** The first message's id, to know it again in the conversation. */
  messageId?: string
}

/** What else a message may carry: pictures, files, how it joins a turn under way. */
export interface SendExtra {
  images?: Json[]
  attachments?: Json[]
  /** `steer` (into the turn) or `interrupt` (stops it first); none while idle. */
  activeTurnBehavior?: string
  messageId?: string
}

type EventHandler = (payload: Json, type: string) => void

const byId = <T extends { id: string }>(list: T[]): Record<string, T> => Object.fromEntries(list.map((x) => [x.id, x]))

/** A random id (RFC 4122 v4), from the platform's cryptographic source. */
export function uuid(): string {
  const b = new Uint8Array(16)
  ;(globalThis as unknown as { crypto: { getRandomValues(a: Uint8Array): Uint8Array } }).crypto.getRandomValues(b)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** A workspace's agents, oldest first. */
export function agentsOfWorkspace(agents: Record<string, Agent>, workspaceId: string): Agent[] {
  return Object.values(agents)
    .filter((a) => a.workspaceId === workspaceId && !a.archived && !a.parentId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

/** The last user message sent from here when the record does not have it yet. */
function keepUnconfirmed(shown: Item[], record: Item[]): Item[] {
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

/**
 * The `agent` of a request starting one (`create_agent_request`,
 * `workspace.create.request`): its config, first message, and the
 * pictures and files sent with it.
 */
export function agentInput(input: NewAgent, cwd: string): Json {
  const config: Json = { provider: input.provider, cwd }
  if (input.model) config.model = input.model
  if (input.modeId) config.modeId = input.modeId
  if (input.thinkingId) config.thinkingOptionId = input.thinkingId
  if (input.features && Object.keys(input.features).length) config.featureValues = input.features
  const agent: Json = { config, labels: {} }
  if (input.images?.length) agent.images = input.images
  if (input.attachments?.length) agent.attachments = input.attachments
  if (input.prompt.trim()) {
    agent.initialPrompt = input.prompt
    agent.clientMessageId = input.messageId ?? uuid()
  }
  return agent
}

export function createSession(client: ServiceClient, hooks: SessionHooks, initial: Partial<SessionState> = {}) {
  const store: StoreApi<SessionState> = createStore<SessionState>(() => ({ ...emptySession(), ...initial }))
  const set = store.setState
  const get = store.getState
  const failed = (what: string) => (error: unknown) => hooks.notify(`${what}: ${(error as Error).message}`, 'error')

  // -------------------------------------------------------------------------
  // Records

  const upsertAgent = (agent: Agent) => set((s) => ({ agents: { ...s.agents, [agent.id]: agent } }))
  const removeAgent = (id: string) =>
    set((s) => {
      const { [id]: _gone, ...agents } = s.agents
      return { agents }
    })
  const upsertBoard = (board: CollabBoard) => set((s) => ({ boards: { ...s.boards, [board.id]: board } }))
  const removeBoard = (id: string) =>
    set((s) => {
      if (!(id in s.boards)) return s
      const { [id]: _gone, ...boards } = s.boards
      return { boards }
    })
  const STREAM_COALESCE_MS = 32
  const pendingStream = new Map<string, Timeline>()
  let streamTimer: ReturnType<typeof setTimeout> | null = null
  let lastStreamFlushAt = 0

  const watchCounts = new Map<string, number>()
  const peekCounts = new Map<string, number>()
  const timelineOrder = new Set<string>(Object.keys(initial.timelines ?? {}))
  // A conversation can be refreshed by opening it, reconnecting, finishing a
  // turn, and a provider replacement at the same time. Keep the newest tail
  // request authoritative. Long histories make an older request slow enough
  // that without this guard it can overwrite the page that arrived later.
  const timelineTailRequests = new Map<string, number>()
  const timelineTailEvents = new Map<string, { request: number; events: TimelineTailEvent[] }>()
  let nextTimelineTailRequest = 0
  let lastSubscribedKey: string | null = null

  const isActiveTimeline = (agentId: string): boolean =>
    watchCounts.has(agentId) || peekCounts.has(agentId) || hooks.watching(agentId)

  const touchTimeline = (agentId: string): void => {
    timelineOrder.delete(agentId)
    timelineOrder.add(agentId)
  }

  function pruneTimelines(timelines: Record<string, Timeline>): Record<string, Timeline> {
    const keys = Object.keys(timelines)
    if (keys.length <= MAX_CACHED_TIMELINES) return timelines
    for (const id of keys) {
      if (!timelineOrder.has(id)) timelineOrder.add(id)
    }
    let next: Record<string, Timeline> | null = null
    let remaining = keys.length
    for (const id of [...timelineOrder]) {
      if (remaining <= MAX_CACHED_TIMELINES) break
      if (!(id in timelines)) {
        timelineOrder.delete(id)
        continue
      }
      if (isActiveTimeline(id)) continue
      if (!next) next = { ...timelines }
      delete next[id]
      timelineOrder.delete(id)
      pendingStream.delete(id)
      remaining -= 1
    }
    return next ?? timelines
  }

  function evictTimelines(): void {
    const current = get().timelines
    const pruned = pruneTimelines(current)
    if (pruned !== current) set({ timelines: pruned })
  }

  const subscribedIds = (extra?: string): string[] => {
    const ids = new Set<string>([...watchCounts.keys(), ...peekCounts.keys()])
    if (extra && hooks.watching(extra)) ids.add(extra)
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

  function flushStream(): void {
    if (streamTimer) {
      clearTimeout(streamTimer)
      streamTimer = null
    }
    if (pendingStream.size === 0) return
    lastStreamFlushAt = Date.now()
    for (const id of pendingStream.keys()) touchTimeline(id)
    const batch = Object.fromEntries(pendingStream)
    pendingStream.clear()
    set((s) => ({ timelines: pruneTimelines({ ...s.timelines, ...batch }) }))
  }

  function queueStreamTimeline(agentId: string, next: Timeline): void {
    touchTimeline(agentId)
    const now = Date.now()
    if (pendingStream.size === 0 && now - lastStreamFlushAt >= STREAM_COALESCE_MS) {
      lastStreamFlushAt = now
      set((s) => ({ timelines: pruneTimelines({ ...s.timelines, [agentId]: next }) }))
      return
    }
    pendingStream.set(agentId, next)
    if (!streamTimer) {
      const wait = Math.max(4, STREAM_COALESCE_MS - (now - lastStreamFlushAt))
      streamTimer = setTimeout(flushStream, wait)
    }
  }

  const patchTimeline = (agentId: string, patch: (t: Timeline) => Partial<Timeline>) =>
    set((s) => {
      const buffered = pendingStream.get(agentId)
      if (buffered) pendingStream.delete(agentId)
      const current = buffered ??
        s.timelines[agentId] ?? { items: [], hasOlder: false, loading: false, loadingOlder: false }
      touchTimeline(agentId)
      return { timelines: pruneTimelines({ ...s.timelines, [agentId]: { ...current, ...patch(current) } }) }
    })

  // -------------------------------------------------------------------------
  // Extension points: what a feature listens to without touching this file.

  const eventHandlers = new Map<string, Set<EventHandler>>()
  const connectedHandlers = new Set<() => void>()

  /** Called with every service event of `type` (`'*'` for all), after the session applied it. */
  function onServiceEvent(type: string, handler: EventHandler): () => void {
    const handlers = eventHandlers.get(type) ?? new Set()
    handlers.add(handler)
    eventHandlers.set(type, handlers)
    return () => {
      handlers.delete(handler)
    }
  }

  /** Called on every (re)connect, once the service is there. */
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

  // -------------------------------------------------------------------------
  // Connection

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

  /** Everything as it is now: on every (re)connect. */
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
      void fetchTimelineTail(agentId, { quiet: true, refreshing: !!get().timelines[agentId] })
    }
    for (const agentId of peekCounts.keys()) {
      if (!refreshIds.has(agentId)) void fetchTimelineTail(agentId, { quiet: true })
    }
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
        set({ agents: byId(agentsOf(p)) })
      }),
      client.request('get_providers_snapshot_request').then(setProviders),
      client
        .request('agent.board.list.request')
        .then((p) => {
          const list = Array.isArray(p.boards) ? p.boards : []
          set({ boards: byId(list.map(boardOf).filter((b): b is CollabBoard => !!b)) })
        })
        .catch(() => {}),
    ])
      .catch(failed('Could not load'))
      .finally(() => client.state.status === 'open' && set({ loaded: true }))
    loadLabels()
    loadSidebarGroups()
  }

  /** The sidebar's groups, from the service. One from before them has none, quietly. */
  function loadSidebarGroups(): void {
    client
      .request('sidebar.group.list.request')
      .then((p) => set({ sidebarGroups: userGroupsOf(p) }))
      .catch(() => {})
  }

  /** The sidebar's groups set (made, renamed, moved, taken away): shown at once, kept by the service. */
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

  /** A conversation put in a group, or (`null`) in none. */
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

  /** A new group, last of them, `agentId` put in it. */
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
            return { workspaces }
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
            const tail = timelineTailEvents.get(agentId)
            if (item && tail && tail.request === timelineTailRequests.get(agentId)) {
              const epoch = typeof payload.epoch === 'string' ? payload.epoch : ''
              const seq = typeof payload.seq === 'number' ? payload.seq : undefined
              if (epoch && seq !== undefined) tail.events.push({ epoch, seq, item })
            }
            const t = pendingStream.get(agentId) ?? get().timelines[agentId]
            const next = item && t ? joinLive(t, item, payload) : null
            if (next) queueStreamTimeline(agentId, { ...t, ...next })
            return
          }
          // A finished turn: the service's own record replaces the rows the deltas built.
          case 'turn_completed':
          case 'turn_failed':
          case 'turn_canceled':
            if (pendingStream.has(agentId)) flushStream()
            if (hooks.watching(agentId)) {
              void loadTimeline(agentId, { quiet: true })
              clearAttention(agentId)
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
        if (agentId && (hooks.watching(agentId) || watchCounts.has(agentId)))
          void loadTimeline(agentId, { quiet: true })
        return
      case 'agent_permission_request':
      case 'agent_permission_resolved':
      case 'agent_attention_required':
        if (agentId) refetchAgent(agentId)
        return
    }
  }

  // -------------------------------------------------------------------------
  // Timelines

  /** A rewind to before `messageId` done: the message and what followed it gone from the screen at once. */
  function cutTimeline(agentId: string, messageId: string): void {
    patchTimeline(agentId, (t) => ({ items: cutBefore(t.items, messageId) }))
  }

  /** `refreshing`: a quiet fetch that says so, for a conversation opened (or reconnected to) with rows kept from before. */
  async function fetchTimelineTail(agentId: string, { quiet = false, refreshing = false } = {}): Promise<void> {
    const request = ++nextTimelineTailRequest
    timelineTailRequests.set(agentId, request)
    timelineTailEvents.set(agentId, { request, events: [] })
    touchTimeline(agentId)
    if (!quiet) patchTimeline(agentId, () => ({ loading: true, error: undefined }))
    else if (refreshing && get().timelines[agentId]) patchTimeline(agentId, () => ({ refreshing: true }))
    try {
      const [payload] = await Promise.all([
        client.request('fetch_agent_timeline_request', {
          agentId,
          direction: 'tail',
          limit: TIMELINE_PAGE,
          projection: 'projected',
        }),
        syncSubscription(agentId),
      ])
      const page = pageOf(payload)
      // A newer refresh for this conversation won the race while this one
      // was reading the service. Its result is stale and must not clear or
      // replace the visible history.
      if (timelineTailRequests.get(agentId) !== request) return
      const buffered = timelineTailEvents.get(agentId)
      if (buffered?.request === request) timelineTailEvents.delete(agentId)
      const events = buffered?.events ?? []
      patchTimeline(agentId, (t) => {
        const merged = mergeTimelineTail(t, page, events, keepUnconfirmed)
        const retained = merged.items === t.items
        // Rows sent from here that the record does not have yet stay. A
        // stream event may have arrived before this page response. Retain a
        // newer cached tail when it already contains the page's user-message
        // anchor. On a first load, replaying the buffered events onto the page
        // keeps the page's history as well as the live reply.
        return {
          items: merged.items,
          hasOlder: merged.hasOlder ?? (retained ? t.hasOlder || page.hasOlder : page.hasOlder),
          startCursor: merged.startCursor ?? (retained ? t.startCursor : page.startCursor),
          endCursor: merged.endCursor,
          loading: false,
          refreshing: false,
          // An earlier failure is over: a quiet refresh that got through must not leave it on screen.
          error: undefined,
        }
      })
      const agent = agentOf(payload.agent)
      if (agent) upsertAgent(agent)
    } catch (error) {
      if (timelineTailRequests.get(agentId) !== request) return
      timelineTailEvents.delete(agentId)
      patchTimeline(agentId, () => ({ loading: false, refreshing: false, error: (error as Error).message }))
    }
  }

  /**
   * Reference-counted timeline subscription for mounted screens (e.g. a chat
   * screen and a stacked worker screen on top of it). Unsubscribes cleanly
   * once the last watcher releases and triggers LRU eviction of inactive timelines.
   */
  function watchTimeline(agentId: string): () => void {
    const prev = watchCounts.get(agentId) ?? 0
    watchCounts.set(agentId, prev + 1)
    touchTimeline(agentId)
    if (prev === 0 && !peekCounts.has(agentId)) {
      void syncSubscription()
    }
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
      if (!peekCounts.has(agentId)) {
        void syncSubscription()
      }
      evictTimelines()
    } else {
      watchCounts.set(agentId, cur - 1)
    }
  }

  async function loadTimeline(agentId: string, { quiet = false, refreshing = false } = {}): Promise<void> {
    await fetchTimelineTail(agentId, { quiet, refreshing })
  }

  /**
   * Reference-counted transient timeline subscription (e.g. peeking at running
   * supervised workers in a header bar or overview sheet) that cleans up on
   * release without ever disturbing explicitly watched timelines.
   */
  function peekTimeline(agentId: string): () => void {
    const prev = peekCounts.get(agentId) ?? 0
    peekCounts.set(agentId, prev + 1)
    touchTimeline(agentId)
    if (prev === 0 && (!watchCounts.has(agentId) || !get().timelines[agentId])) {
      void fetchTimelineTail(agentId, { quiet: true })
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const cur = peekCounts.get(agentId) ?? 0
      if (cur <= 1) {
        peekCounts.delete(agentId)
        if (!watchCounts.has(agentId)) {
          void syncSubscription()
        }
        evictTimelines()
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
      const payload = await client.request('fetch_agent_timeline_request', {
        agentId,
        direction: 'before',
        cursor: timeline.startCursor,
        limit: TIMELINE_PAGE,
        projection: 'projected',
      })
      const page = pageOf(payload)
      patchTimeline(agentId, (t) => ({
        items: [...page.items, ...t.items],
        hasOlder: page.hasOlder,
        startCursor: page.startCursor ?? t.startCursor,
        loadingOlder: false,
      }))
    } catch (error) {
      patchTimeline(agentId, () => ({ loadingOlder: false }))
      failed('Could not load earlier messages')(error)
    }
  }

  /** The agent, and its workspace, seen: no dot left for them. */
  function clearAttention(agentId: string): void {
    const agent = get().agents[agentId]
    client.request('clear_agent_attention', { agentId }).catch(() => {})
    if (agent?.workspaceId)
      client.request('workspace.clear_attention.request', { workspaceId: agent.workspaceId }).catch(() => {})
  }

  /** A conversation opened: its timeline loaded (kept as it was while it comes), its attention cleared. */
  function openAgent(agentId: string): void {
    const agent = get().agents[agentId]
    const kept = !!get().timelines[agentId]
    void loadTimeline(agentId, { quiet: kept, refreshing: kept })
    if (agent && (agent.requiresAttention || (agent.workspaceId && get().workspaces[agent.workspaceId]?.status)))
      clearAttention(agentId)
  }

  // -------------------------------------------------------------------------
  // Agents

  async function sendMessage(agentId: string, text: string, extra: SendExtra = {}): Promise<boolean> {
    const messageId = extra.messageId ?? uuid()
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

  function stopAgent(agentId: string): void {
    client.request('cancel_agent_request', { agentId }).catch(failed('Could not stop'))
  }

  /** A conversation that waits for its usage limit to lift stays stopped (`Agent.continueAt`). */
  function cancelContinue(agentId: string): void {
    client.request('agent.continue.cancel.request', { agentId }).catch(failed('Could not turn it off'))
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
    // The permission's own id goes in `requestId`; the service answers with
    // `agent_permission_resolved`, not a response.
    client.send('agent_permission_response', { agentId, requestId: permissionId, response })
    // Shown answered at once; the service's record follows.
    const agent = get().agents[agentId]
    if (agent) upsertAgent({ ...agent, pending: agent.pending.filter((p) => p.id !== permissionId) })
  }

  /** Someone started on an answer to a question that would go on without one: it waits for them now. */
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

  /** A model picker opened: newer models, if any came out, follow as a snapshot. An older service has no such request. */
  const freshenModels = (): void => {
    client.request('provider.models.freshen.request').catch(() => {})
  }

  /**
   * The conversation continued by another agent, in place (the service's structured handoff): its timeline
   * kept, a brief of it handed to `provider`. The model, else that agent's default; the permission level
   * carried over by the service. Refused while the agent works.
   */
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

  /** Pins a conversation on its own: under "Pinned". */
  function pinAgent(agentId: string, pinned: boolean): void {
    const agent = get().agents[agentId]
    if (agent) upsertAgent({ ...agent, pinned })
    client
      .request('update_agent_request', { agentId, labels: { 'aries.pinned': pinned ? '1' : '0' } })
      .catch(failed('Could not pin'))
  }

  /** Mutes a conversation: it notifies only of a question, an approval or a failure. */
  function muteAgent(agentId: string, muted: boolean): void {
    const agent = get().agents[agentId]
    if (agent) upsertAgent({ ...agent, muted })
    client
      .request('update_agent_request', { agentId, labels: { 'aries.muted': muted ? '1' : '0' } })
      .catch(failed('Could not change its notifications'))
  }

  const archiveAgent = (agentId: string): Promise<boolean> =>
    client
      .request('archive_agent_request', { agentId })
      .then(() => true)
      .catch((error) => {
        failed('Could not archive')(error)
        return false
      })

  /** A new agent in an existing workspace; its id, or null. */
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

  // -------------------------------------------------------------------------
  // Projects and workspaces

  async function addProject(cwd: string): Promise<Project | null> {
    try {
      const payload = await client.request('project.add.request', { cwd })
      const project = projectOf(payload.project)
      if (project) set((s) => ({ projects: { ...s.projects, [project.id]: project } }))
      return project ?? null
    } catch (error) {
      failed('Could not add the project')(error)
      return null
    }
  }

  function pinWorkspace(workspaceId: string, pinned: boolean): void {
    const workspace = get().workspaces[workspaceId]
    if (workspace) set((s) => ({ workspaces: { ...s.workspaces, [workspaceId]: { ...workspace, pinned } } }))
    client.request('workspace.pin.set.request', { workspaceId, pinned }).catch(failed('Could not pin'))
  }

  return {
    store,
    client,
    messagePictures: (agentId: string, messageId: string) => messagePictures(client, agentId, messageId),
    start,
    flushStream,
    stop: () => {
      flushStream()
      lastSubscribedKey = null
      client.stop()
    },
    onServiceEvent,
    onConnected,
    watchTimeline,
    unwatchTimeline,
    loadTimeline,
    peekTimeline,
    cutTimeline,
    loadOlder,
    openAgent,
    clearAttention,
    upsertAgent,
    upsertBoard,
    sendMessage,
    stopAgent,
    cancelContinue,
    answerPermission,
    snoozePermission,
    setAgentModel,
    setAgentMode,
    setAgentThinking,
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
    addProject,
    pinWorkspace,
  }
}
