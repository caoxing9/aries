import { createStore, type StoreApi } from 'zustand/vanilla'
import { type ConnState, type ServiceClient, uuid } from './client'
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
  joinLiveInPlace,
  type Earlier,
  olderAsk,
  refreshTail,
  type TimelineTailEvent,
  withOlder,
} from './timeline'
import { messagePictures, wholeTool } from './conversation'
import { type UserGroup, userGroupsOf } from './sidebar'

type Json = Record<string, unknown>

export const MAX_CACHED_TIMELINES = 20

export interface Timeline {
  items: Item[]
  hasOlder: boolean
  startCursor?: Cursor
  endCursor?: Cursor
  earlier?: Earlier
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

export interface SessionHooks {
  notify(message: string, tone?: 'info' | 'error'): void
  watching(agentId: string): boolean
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
  prompt: string
  images?: Json[]
  attachments?: Json[]
  messageId?: string
}

export interface SendExtra {
  images?: Json[]
  attachments?: Json[]
  activeTurnBehavior?: string
  messageId?: string
}

type EventHandler = (payload: Json, type: string) => void

const byId = <T extends { id: string }>(list: T[]): Record<string, T> => Object.fromEntries(list.map((x) => [x.id, x]))

export { uuid }

export function agentsOfWorkspace(agents: Record<string, Agent>, workspaceId: string): Agent[] {
  return Object.values(agents)
    .filter((a) => a.workspaceId === workspaceId && !a.archived && !a.parentId)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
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

export function createSession(client: ServiceClient, hooks: SessionHooks, initial: Partial<SessionState> = {}) {
  const store: StoreApi<SessionState> = createStore<SessionState>(() => ({ ...emptySession(), ...initial }))
  const set = store.setState
  const get = store.getState
  const failed = (what: string) => (error: unknown) => hooks.notify(`${what}: ${(error as Error).message}`, 'error')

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
  const pendingStream = new Map<string, { timeline: Timeline; shared: boolean }>()
  let streamTimer: ReturnType<typeof setTimeout> | null = null
  let lastStreamFlushAt = 0

  const watchCounts = new Map<string, number>()
  const peekCounts = new Map<string, number>()
  const timelineOrder = new Set<string>(Object.keys(initial.timelines ?? {}))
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
    const batch: Record<string, Timeline> = {}
    for (const [id, entry] of pendingStream) {
      touchTimeline(id)
      entry.shared = true
      batch[id] = entry.timeline
    }
    pendingStream.clear()
    set((s) => ({ timelines: pruneTimelines({ ...s.timelines, ...batch }) }))
  }

  function applyStreamDelta(agentId: string, item: Item, payload: Json): void {
    const existing = pendingStream.get(agentId)
    if (existing) {
      if (existing.shared) {
        existing.timeline = { ...existing.timeline, items: existing.timeline.items.slice() }
        existing.shared = false
      }
      const res = joinLiveInPlace(existing.timeline.items, existing.timeline.endCursor, item, payload)
      if (!res) return
      existing.timeline.endCursor = res.endCursor
      if (res.gap) existing.timeline.gap = true
      touchTimeline(agentId)
      return
    }
    const base = get().timelines[agentId]
    if (!base) return
    const now = Date.now()
    if (pendingStream.size === 0 && now - lastStreamFlushAt >= STREAM_COALESCE_MS) {
      const next = joinLive(base, item, payload)
      if (!next) return
      touchTimeline(agentId)
      lastStreamFlushAt = now
      set((s) => ({ timelines: pruneTimelines({ ...s.timelines, [agentId]: { ...base, ...next } }) }))
      return
    }
    const epoch = typeof payload.epoch === 'string' ? payload.epoch : undefined
    const seq = typeof payload.seq === 'number' ? payload.seq : undefined
    if (epoch && seq !== undefined && base.endCursor?.epoch === epoch && seq <= base.endCursor.seq) return
    const draftItems = base.items.slice()
    const res = joinLiveInPlace(draftItems, base.endCursor, item, payload)
    if (!res) return
    const draft: Timeline = {
      ...base,
      items: res.changed ? draftItems : base.items,
      endCursor: res.endCursor,
      ...(res.gap ? { gap: true } : {}),
    }
    touchTimeline(agentId)
    pendingStream.set(agentId, { timeline: draft, shared: !res.changed })
    if (!streamTimer) {
      const wait = Math.max(4, STREAM_COALESCE_MS - (now - lastStreamFlushAt))
      streamTimer = setTimeout(flushStream, wait)
    }
  }

  const patchTimeline = (agentId: string, patch: (t: Timeline) => Partial<Timeline>) =>
    set((s) => {
      const buffered = pendingStream.get(agentId)
      if (buffered) {
        buffered.shared = true
        pendingStream.delete(agentId)
      }
      const current = buffered?.timeline ??
        s.timelines[agentId] ?? { items: [], hasOlder: false, loading: false, loadingOlder: false }
      touchTimeline(agentId)
      return { timelines: pruneTimelines({ ...s.timelines, [agentId]: { ...current, ...patch(current) } }) }
    })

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
            if (item) applyStreamDelta(agentId, item, payload)
            return
          }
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

  function cutTimeline(agentId: string, messageId: string): void {
    patchTimeline(agentId, (t) => ({ items: cutBefore(t.items, messageId) }))
  }

  const askTimeline = (agentId: string, body: Json) =>
    client.request('fetch_agent_timeline_request', { agentId, ...body, brief: true, projection: 'projected' })

  async function fetchTimelineTail(agentId: string, { quiet = false, refreshing = false } = {}): Promise<void> {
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
          current: () => {
            const pending = pendingStream.get(agentId)
            if (pending) {
              pending.shared = true
              return pending.timeline
            }
            return get().timelines[agentId]
          },
          events: () => timelineTailEvents.get(agentId)?.events ?? [],
          stale: () => timelineTailRequests.get(agentId) !== request,
          keepUnconfirmed,
        }),
        syncSubscription(agentId),
      ])
      if (!fresh || timelineTailRequests.get(agentId) !== request) return
      timelineTailEvents.delete(agentId)
      patchTimeline(agentId, () => ({
        ...fresh.timeline,
        hasOlder: fresh.timeline.hasOlder === true,
        loading: false,
        refreshing: false,
        error: undefined,
      }))
      const { payload } = fresh
      const agent = agentOf(payload.agent)
      if (agent) upsertAgent(agent)
    } catch (error) {
      if (timelineTailRequests.get(agentId) !== request) return
      timelineTailEvents.delete(agentId)
      patchTimeline(agentId, () => ({ loading: false, refreshing: false, error: (error as Error).message }))
    }
  }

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
      const payload = await askTimeline(agentId, olderAsk(timeline))
      patchTimeline(agentId, (t) => ({ ...withOlder(t, timeline, payload), loadingOlder: false }))
    } catch (error) {
      patchTimeline(agentId, () => ({ loadingOlder: false }))
      failed('Could not load earlier messages')(error)
    }
  }

  function clearAttention(agentId: string): void {
    const agent = get().agents[agentId]
    client.request('clear_agent_attention', { agentId }).catch(() => {})
    if (agent?.workspaceId)
      client.request('workspace.clear_attention.request', { workspaceId: agent.workspaceId }).catch(() => {})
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
    client
      .request('archive_agent_request', { agentId })
      .then(() => true)
      .catch((error) => {
        failed('Could not archive')(error)
        return false
      })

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
    wholeTool: (agentId: string, tool: Extract<Item, { kind: 'tool' }>) => wholeTool(client, agentId, tool),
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
