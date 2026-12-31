import { createStore, type StoreApi } from 'zustand/vanilla'
import { uuid } from './client'
import {
  type BackgroundItem,
  backgroundOf,
  attachmentNames,
  capRecord,
  commandsOf,
  enqueue,
  fileFrames,
  type ImageInput,
  imagesJson,
  mergeSubTimelineItems,
  type Queued,
  readableName,
  removeQueued,
  removeSubagents,
  type RewindMode,
  type SendBehavior,
  type SlashCommand,
  type Subagent,
  subagentOf,
  type SubTimeline,
  subTimelineKey,
  type Suggestion,
  suggestionsOf,
  textToSend,
  uniqueBy,
  UPLOAD_LIMIT,
  upsertSubagent,
} from './conversation'
import { t, tf } from './i18n'
import { type RoleMentionRef, roleMentionsOf } from './mentions'
import { type Agent, isBusyOrWaiting, isRunning } from './model'
import type { Session } from './session'
import { type Item, itemOf, settled } from './timeline'

type Json = Record<string, unknown>

const DEFAULT_MAX_SUB_TIMELINES = 20
const UPLOAD_TIMEOUT_MS = 120_000

export interface ChatFileAttachment {
  id: string
  kind: 'file'
  name: string
  mime: string
  size: number
  status: 'uploading' | 'ready' | 'failed'
  file?: Json
  context?: boolean
}

export type ChatImageAttachment<ImgExtra extends object = Record<never, never>> = {
  id: string
  kind: 'image'
  name: string
  mime: string
  data: string
} & ImgExtra

export type ChatAttachment<ImgExtra extends object = Record<never, never>> =
  | ChatImageAttachment<ImgExtra>
  | ChatFileAttachment

export interface ConversationCoreState<ImgExtra extends object = Record<never, never>> {
  attachments: Record<string, ChatAttachment<ImgExtra>[]>
  queues: Record<string, Queued[]>
  held: Record<string, boolean>
  sendNextAs: SendBehavior | null
  commands: Record<string, SlashCommand[] | 'loading'>
  suggestions: { cwd: string; query: string; entries: Suggestion[] } | null
  subagents: Record<string, Subagent[]>
  subTimelines: Record<string, SubTimeline>
  background: Record<string, BackgroundItem[]>
}

export interface ConversationStoreAdapter<ImgExtra extends object = Record<never, never>> {
  getState: () => ConversationCoreState<ImgExtra>
  getInitialState?: () => ConversationCoreState<ImgExtra>
  setState: (
    partial:
      | Partial<ConversationCoreState<ImgExtra>>
      | ((state: ConversationCoreState<ImgExtra>) => Partial<ConversationCoreState<ImgExtra>>),
  ) => void
  subscribe: (
    listener: (state: ConversationCoreState<ImgExtra>, prevState: ConversationCoreState<ImgExtra>) => void,
  ) => () => void
}

export interface DeliverInfo {
  agentId: string
  messageId: string
  text: string
  images: ImageInput[]
  attachments: Json[]
  fileNames: string[]
}

export interface DeliveredInfo {
  agentId: string
  messageId: string
  text: string
  ok: boolean
}

export interface UploadResult {
  file?: Json
  error?: string
}

export interface UploadSettledInfo {
  key: string
  id: string
  present: boolean
  result: UploadResult
}

export interface UploadFileBytesOptions {
  id?: string
  name: string
  mime: string
  bytes: Uint8Array
  modifiedAt?: string
  insert?: 'append' | 'skip'
  onStart?: (id: string, name: string) => void
}

export interface UploadFileBytesResult {
  ok: boolean
  id: string
  file?: Json
  error?: string
}

export interface SendOrQueueOptions {
  text: string
  images: ImageInput[]
  attachments: Json[]
  conversations?: { id: string; name: string }[]
  behavior?: SendBehavior
  draft?: Queued['draft']
}

export interface ConversationStoreOptions<ImgExtra extends object = Record<never, never>> {
  store?: ConversationStoreAdapter<ImgExtra>
  notify: (message: string, tone?: 'info' | 'error') => void
  defaultBehavior: () => SendBehavior
  canFlushQueues?: () => boolean
  maxSubTimelines?: number
  maxAgentCache?: number
  keepSubTimelineKey?: () => string | undefined
  pruneArchived?: boolean
  onDeliver?: (info: DeliverInfo) => void
  onDelivered?: (info: DeliveredInfo) => void
  onUploadSettled?: (info: UploadSettledInfo) => void
  onSubagentsRemoved?: (parentId: string, ids: ReadonlySet<string>) => void
  onAgentsPruned?: (agentIds: ReadonlySet<string>) => void
}

interface PendingUpload {
  resolve: (result: UploadResult) => void
  timer: ReturnType<typeof setTimeout>
}

const nonEmptyIds = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && id.length > 0) : []

export function dropKeys<T>(record: Record<string, T>, removed: ReadonlySet<string>): [Record<string, T>, boolean] {
  let changed = false
  for (const id of removed) {
    if (id in record) {
      changed = true
      break
    }
  }
  if (!changed) return [record, false]
  const next = { ...record }
  for (const id of removed) delete next[id]
  return [next, true]
}

export function commandsKey(agentId?: string, provider?: string, cwd?: string): string {
  return agentId ?? `${provider ?? ''}|${cwd ?? ''}`
}

export const emptyConversationCore = <
  ImgExtra extends object = Record<never, never>,
>(): ConversationCoreState<ImgExtra> => ({
  attachments: {},
  queues: {},
  held: {},
  sendNextAs: null,
  commands: {},
  suggestions: null,
  subagents: {},
  subTimelines: {},
  background: {},
})

export type ConversationStore<ImgExtra extends object = Record<never, never>> = ReturnType<
  typeof createConversationStore<ImgExtra>
>

export function createConversationStore<ImgExtra extends object = Record<never, never>>(
  options: ConversationStoreOptions<ImgExtra>,
) {
  const canFlushQueues = options.canFlushQueues ?? (() => true)
  const maxSubTimelines = options.maxSubTimelines ?? DEFAULT_MAX_SUB_TIMELINES
  const maxAgentCache = options.maxAgentCache
  const pruneArchived = options.pruneArchived ?? false

  const store: StoreApi<ConversationCoreState<ImgExtra>> = options.store
    ? (() => {
        const initialSnapshot = options.store.getState()
        return {
          getState: options.store.getState,
          getInitialState: options.store.getInitialState ?? (() => initialSnapshot),
          setState: options.store.setState as StoreApi<ConversationCoreState<ImgExtra>>['setState'],
          subscribe: options.store.subscribe,
        }
      })()
    : createStore<ConversationCoreState<ImgExtra>>(() => emptyConversationCore<ImgExtra>())

  const set = store.setState
  const get = store.getState
  const failed = (what: string) => (error: unknown) => options.notify(`${what}: ${(error as Error).message}`, 'error')
  const capAgent = <T>(record: Record<string, T>, keepKey?: string): Record<string, T> =>
    maxAgentCache !== undefined ? capRecord(record, maxAgentCache, keepKey) : record

  let session: Session | null = null
  let unbindSession: (() => void) | null = null
  let sessionGen = 0
  let suggestSeq = 0

  const sessionBindListeners = new Set<() => void>()
  const uploads = new Map<string, PendingUpload>()
  const sendingQueued = new Set<string>()
  const immediate = new Set<{ agentId: string; resume: boolean }>()
  const edits = new Map<string, { at: number; autoHeld: boolean }>()
  let sentSnapshots = new WeakSet<Agent>()
  const askingCommands = new Set<string>()
  const subagentLoadGen = new Map<string, number>()
  const subagentPendingUpserts = new Map<string, Map<string, Subagent>>()
  const subagentPendingRemovals = new Map<string, Set<string>>()
  const backgroundLoadGen = new Map<string, number>()
  const subTimelineLoadGen = new Map<string, number>()
  const subTimelineInFlight = new Set<string>()
  const subWatchCounts = new Map<string, number>()
  const subTimelineOrder = new Set<string>()

  const touchSubTimeline = (key: string): void => {
    subTimelineOrder.delete(key)
    subTimelineOrder.add(key)
  }

  const resolvePendingUpload = (id: string, result: UploadResult): void => {
    const entry = uploads.get(id)
    if (!entry) return
    clearTimeout(entry.timer)
    uploads.delete(id)
    entry.resolve(result)
  }

  const attachmentsOf = (key: string): ChatAttachment<ImgExtra>[] => get().attachments[key] ?? []

  const patchAttachments = (
    key: string,
    patch: (list: ChatAttachment<ImgExtra>[]) => ChatAttachment<ImgExtra>[],
  ): void => {
    set((s) => ({ attachments: { ...s.attachments, [key]: patch(s.attachments[key] ?? []) } }))
  }

  const removeAttachment = (key: string, id: string): void =>
    patchAttachments(key, (list) => list.filter((a) => a.id !== id))

  function clearAttachments(key: string, mode: 'delete' | 'empty' = 'delete'): void {
    if (mode === 'empty') {
      set((s) => ({ attachments: { ...s.attachments, [key]: [] } }))
      return
    }
    set((s) => {
      if (!(key in s.attachments)) return s
      const { [key]: _gone, ...attachments } = s.attachments
      return { attachments }
    })
  }

  const putAttachments = (key: string, list: ChatAttachment<ImgExtra>[]): void =>
    patchAttachments(key, (now) => [...now, ...list])

  const uploading = (key: string): boolean =>
    attachmentsOf(key).some((a) => a.kind === 'file' && a.status === 'uploading')

  const payloadOf = (list: readonly ChatAttachment<ImgExtra>[]): { images: ImageInput[]; attachments: Json[] } => ({
    images: list.flatMap((a) => (a.kind === 'image' ? [{ name: a.name, mime: a.mime, data: a.data }] : [])),
    attachments: list.flatMap((a) => (a.kind === 'file' && a.status === 'ready' && a.file ? [a.file] : [])),
  })

  const markFile = (key: string, id: string, patch: Partial<ChatFileAttachment>): void =>
    patchAttachments(key, (list) => list.map((a) => (a.id === id && a.kind === 'file' ? { ...a, ...patch } : a)))

  async function uploadFileBytes(key: string, opts: UploadFileBytesOptions): Promise<UploadFileBytesResult> {
    const insert = opts.insert ?? 'append'
    const id = opts.id ?? uuid()
    const mime = opts.mime || 'application/octet-stream'
    const name =
      insert === 'skip'
        ? opts.name
        : readableName(
            opts.name,
            'file',
            attachmentsOf(key).map((a) => a.name),
          )
    if (opts.bytes.length > UPLOAD_LIMIT) {
      if (insert === 'skip') removeAttachment(key, id)
      const error = tf('“{}” is too large to attach', name)
      options.notify(error, 'error')
      return { ok: false, id, error }
    }
    if (insert !== 'skip') {
      const chip: ChatFileAttachment = { id, kind: 'file', name, mime, size: opts.bytes.length, status: 'uploading' }
      patchAttachments(key, (list) => [...list, chip])
    }
    opts.onStart?.(id, name)
    const client = session?.client
    if (!client || client.state.status !== 'open') {
      const error = t('Not connected')
      const present = attachmentsOf(key).some((a) => a.id === id)
      if (present) markFile(key, id, { status: 'failed' })
      options.onUploadSettled?.({ key, id, present, result: { error } })
      options.notify(tf('Could not upload “{}”: {}', name, error), 'error')
      return { ok: false, id, error }
    }
    const startGen = sessionGen
    const modifiedAt = opts.modifiedAt ?? new Date().toISOString()
    const result = await new Promise<UploadResult>((resolve) => {
      const timer = setTimeout(() => {
        if (uploads.delete(id)) resolve({ error: t('The upload timed out') })
      }, UPLOAD_TIMEOUT_MS)
      uploads.set(id, { resolve, timer })
      try {
        client.send('file.upload.request', {
          requestId: id,
          fileName: name,
          mimeType: mime,
          size: opts.bytes.length,
          modifiedAt,
        })
        for (const frame of fileFrames(id, name, mime, modifiedAt, opts.bytes)) client.sendBinary(frame)
      } catch (error) {
        clearTimeout(timer)
        if (uploads.delete(id)) resolve({ error: (error as Error).message })
      }
    })
    const present = attachmentsOf(key).some((a) => a.id === id)
    if (result.file) {
      if (present) markFile(key, id, { status: 'ready', file: result.file })
      options.onUploadSettled?.({ key, id, present, result })
      return { ok: true, id, file: result.file }
    }
    const error = result.error ?? t('Upload failed')
    if (present) markFile(key, id, { status: 'failed' })
    options.onUploadSettled?.({ key, id, present, result: { error } })
    if (present && sessionGen === startGen) options.notify(tf('Could not upload “{}”: {}', name, error), 'error')
    return { ok: false, id, error }
  }

  const isUploadInFlight = (id: string): boolean => uploads.has(id)

  function markOrphanedUploadsFailed(excludeKey?: (key: string) => boolean): void {
    const lost = (a: ChatAttachment<ImgExtra>) => a.kind === 'file' && a.status === 'uploading' && !uploads.has(a.id)
    for (const [key, list] of Object.entries(get().attachments)) {
      if (excludeKey?.(key) || !list.some(lost)) continue
      patchAttachments(key, (now) => now.map((a) => (a.kind === 'file' && lost(a) ? { ...a, status: 'failed' } : a)))
    }
  }

  async function deliver(
    agentId: string,
    text: string,
    images: ImageInput[],
    attachments: Json[],
    behavior?: 'steer' | 'interrupt',
    roleMentions?: RoleMentionRef[],
    messageId = uuid(),
  ): Promise<boolean> {
    const said = textToSend(text, images)
    const fileNames = attachments.map((a) => String(a.fileName ?? 'file'))
    options.onDeliver?.({ agentId, messageId, text: said, images, attachments, fileNames })
    const gen = sessionGen
    const before = session?.store?.getState?.()?.agents[agentId]
    const ok = session
      ? await session.sendMessage(agentId, said, {
          messageId,
          images: imagesJson(images),
          attachments,
          activeTurnBehavior: behavior,
          ...(roleMentions !== undefined ? { roleMentions } : {}),
        })
      : false
    if (ok && sessionGen === gen && before) sentSnapshots.add(before)
    options.onDelivered?.({ agentId, messageId, text: said, ok })
    return ok
  }

  function stopAutoResume(agentId: string): void {
    for (const request of immediate) {
      if (request.agentId === agentId) request.resume = false
    }
  }

  function removeFromQueue(agentId: string, id: string): void {
    const { queues, held } = get()
    if (!queues[agentId]?.some((q) => q.id === id)) return
    const next = removeQueued(queues[agentId], id)
    const edit = edits.get(agentId)
    if (!next.length) edits.delete(agentId)
    set({
      queues: { ...queues, [agentId]: next },
      ...(!next.length && edit?.autoHeld ? { held: { ...held, [agentId]: false } } : {}),
    })
  }

  function takeQueuedForEdit(agentId: string, id: string): Queued | undefined {
    const { queues, held } = get()
    const list = queues[agentId]
    const at = list?.findIndex((q) => q.id === id) ?? -1
    if (at < 0 || sendingQueued.has(id)) return undefined
    const item = list[at]
    if (list.length === 1) {
      removeFromQueue(agentId, id)
      return item
    }
    stopAutoResume(agentId)
    const edit = edits.get(agentId)
    edits.set(agentId, { at: Math.min(at, edit?.at ?? at), autoHeld: edit?.autoHeld ?? !held[agentId] })
    set({
      queues: { ...queues, [agentId]: removeQueued(list, id) },
      held: { ...held, [agentId]: true },
    })
    return item
  }

  async function sendQueued(agentId: string, id: string, behavior?: 'steer' | 'interrupt'): Promise<boolean> {
    const item = get().queues[agentId]?.find((q) => q.id === id)
    if (!item || !session || sendingQueued.has(id)) return false
    const gen = sessionGen
    sendingQueued.add(id)
    let ok = false
    try {
      ok = await deliver(agentId, item.text, item.images, item.attachments, behavior, item.roleMentions, item.id)
    } finally {
      if (sessionGen === gen) sendingQueued.delete(id)
    }
    if (sessionGen !== gen) return ok
    if (ok) {
      removeFromQueue(agentId, id)
    } else {
      set((s) => {
        const cur = s.queues[agentId]
        if (!cur?.includes(item)) return s
        return { queues: { ...s.queues, [agentId]: cur.map((q) => (q === item ? { ...q, failed: true } : q)) } }
      })
    }
    return ok
  }

  async function sendImmediate(
    agentId: string,
    item: Queued,
    behavior: 'steer' | 'interrupt' | undefined,
    autoHeld: boolean,
  ): Promise<void> {
    const request = { agentId, resume: !!get().held[agentId] }
    immediate.add(request)
    const ok = await deliver(
      agentId,
      item.text,
      item.images,
      item.attachments,
      behavior,
      item.roleMentions,
      item.id,
    ).catch(() => false)
    if (!immediate.delete(request)) return
    const { queues, held } = get()
    const release = request.resume && held[agentId] && (ok || autoHeld)
    if (!ok) {
      set({
        queues: { ...queues, [agentId]: [{ ...item, failed: true }, ...(queues[agentId] ?? [])] },
        ...(release ? { held: { ...held, [agentId]: false } } : {}),
      })
    } else if (release) {
      set({ held: { ...held, [agentId]: false } })
    } else {
      flushQueues()
    }
  }

  function sendOrQueue(agent: Agent, opts: SendOrQueueOptions): 'queued' | 'delivered' {
    const key = agent.id
    const { held, queues, sendNextAs } = get()
    const behavior = opts.behavior ?? sendNextAs ?? options.defaultBehavior()
    const text = opts.text.trim()
    const said = textToSend(text, opts.images)
    const labels = attachmentNames(opts.images, opts.attachments)
    const providers = session?.store?.getState?.()?.providers ?? []
    const item: Queued = {
      id: uuid(),
      text,
      images: opts.images,
      attachments: opts.attachments,
      ...(opts.conversations ? { conversations: opts.conversations } : {}),
      ...(opts.draft ? { draft: opts.draft } : {}),
      roleMentions: roleMentionsOf(said, providers, labels),
    }
    const edit = edits.get(key)
    edits.delete(key)
    if (isBusyOrWaiting(agent) && behavior === 'queue' && agent.pending.length === 0) {
      const next = enqueue(queues[key], item, edit?.at)
      set({ sendNextAs: null, held: { ...held, [key]: false }, queues: { ...queues, [key]: next } })
      return 'queued'
    }
    set({ sendNextAs: null })
    const mode = isRunning(agent) ? (behavior === 'steer' ? 'steer' : 'interrupt') : undefined
    void sendImmediate(key, item, mode, !!edit?.autoHeld)
    return 'delivered'
  }

  const setSendNextAs = (behavior: SendBehavior | null): void => set({ sendNextAs: behavior })

  function holdQueue(agentId: string, held: boolean): void {
    stopAutoResume(agentId)
    const edit = edits.get(agentId)
    if (edit) edit.autoHeld = false
    set((s) => ({ held: { ...s.held, [agentId]: held } }))
  }

  function flushQueues(): void {
    if (!canFlushQueues()) return
    const { queues, held } = get()
    const agents = session?.store?.getState?.()?.agents ?? {}
    const pending = new Set(Array.from(immediate, (request) => request.agentId))
    for (const [agentId, list] of Object.entries(queues)) {
      const agent = agents[agentId]
      const next = list[0]
      if (!next || next.failed || !agent || held[agentId]) continue
      if (pending.has(agentId)) continue
      if (sentSnapshots.has(agent)) continue
      if (list.some((q) => sendingQueued.has(q.id))) continue
      if (isBusyOrWaiting(agent) || agent.pending.length > 0) continue
      void sendQueued(agentId, next.id)
    }
  }

  function loadCommands(agentId?: string, provider?: string, cwd?: string): void {
    const activeSession = session
    const key = commandsKey(agentId, provider, cwd)
    if (!activeSession || askingCommands.has(key)) return
    if (!agentId && (!provider || !cwd)) return
    const gen = sessionGen
    askingCommands.add(key)
    if (!Array.isArray(get().commands[key])) {
      set((s) => ({ commands: capAgent({ ...s.commands, [key]: 'loading' }, key) }))
    }
    const body: Json = agentId ? { agentId } : { agentId: key, provider, cwd }
    activeSession.client
      .request('list_commands_request', body, 60_000)
      .then((p) => {
        if (sessionGen !== gen) return
        set((s) => ({ commands: capAgent({ ...s.commands, [key]: commandsOf(p) }, key) }))
      })
      .catch(() => {
        if (sessionGen !== gen) return
        set((s) => {
          const known = s.commands[key]
          return { commands: capAgent({ ...s.commands, [key]: Array.isArray(known) ? known : [] }, key) }
        })
      })
      .finally(() => {
        if (sessionGen === gen) askingCommands.delete(key)
      })
  }

  function suggestFiles(cwd: string, query: string): void {
    const activeSession = session
    if (!activeSession) return
    const seq = ++suggestSeq
    const gen = sessionGen
    activeSession.client
      .request('directory_suggestions_request', {
        query,
        cwd,
        includeFiles: true,
        includeDirectories: true,
        limit: 12,
      })
      .then((p) => {
        if (seq === suggestSeq && gen === sessionGen) set({ suggestions: { cwd, query, entries: suggestionsOf(p) } })
      })
      .catch(() => {
        if (seq === suggestSeq && gen === sessionGen) set({ suggestions: { cwd, query, entries: [] } })
      })
  }

  async function rewind(agentId: string, messageId: string, mode: RewindMode): Promise<boolean> {
    const activeSession = session
    if (!activeSession) return false
    try {
      await activeSession.client.request('agent.rewind.request', { agentId, messageId, mode }, 120_000)
      if (mode !== 'files') activeSession.cutTimeline(agentId, messageId)
      options.notify(mode === 'files' ? t('Files rewound') : t('Rewound'))
      return true
    } catch (error) {
      failed(t('Rewind failed'))(error)
      return false
    }
  }

  async function fork(agent: Agent): Promise<string | null> {
    const activeSession = session
    if (!agent.workspaceId || !activeSession) return null
    try {
      const payload = await activeSession.client.request('agent.fork_context.request', { agentId: agent.id })
      const file = payload.attachment
      if (!file || typeof file !== 'object') {
        options.notify(t('Nothing to fork yet'))
        return null
      }
      const key = `new:${agent.workspaceId}`
      patchAttachments(key, (list) => [
        ...list.filter((a) => !(a.kind === 'file' && a.context)),
        {
          id: uuid(),
          kind: 'file',
          name: agent.title,
          mime: 'text/markdown',
          size: Number((file as Json).size ?? 0),
          status: 'ready',
          file: file as Json,
          context: true,
        },
      ])
      return key
    } catch (error) {
      failed(t('Fork failed'))(error)
      return null
    }
  }

  function loadAgentWork(agentId: string): void {
    const activeSession = session
    if (!activeSession) return
    const sessionAtStart = sessionGen
    const gen = (subagentLoadGen.get(agentId) ?? 0) + 1
    subagentLoadGen.set(agentId, gen)
    const pending = new Map<string, Subagent>()
    const pendingRemovals = new Set<string>()
    subagentPendingUpserts.set(agentId, pending)
    subagentPendingRemovals.set(agentId, pendingRemovals)
    activeSession.client
      .request('agent.provider_subagents.list.request', { parentAgentId: agentId })
      .then((p) => {
        if (sessionGen !== sessionAtStart || subagentLoadGen.get(agentId) !== gen) return
        subagentPendingUpserts.delete(agentId)
        subagentPendingRemovals.delete(agentId)
        let list = uniqueBy(
          Array.isArray(p?.subagents) ? p.subagents.map(subagentOf).filter((s): s is Subagent => !!s) : [],
          (s) => s.id,
        )
        if (pendingRemovals.size > 0) list = removeSubagents(list, [...pendingRemovals])
        for (const liveSub of pending.values()) list = upsertSubagent(list, liveSub)
        set((s) => ({ subagents: capAgent({ ...s.subagents, [agentId]: list }, agentId) }))
      })
      .catch(() => {
        if (sessionGen === sessionAtStart && subagentLoadGen.get(agentId) === gen) {
          subagentPendingUpserts.delete(agentId)
          subagentPendingRemovals.delete(agentId)
        }
      })
    const bgGen = (backgroundLoadGen.get(agentId) ?? 0) + 1
    backgroundLoadGen.set(agentId, bgGen)
    activeSession.client
      .request('agent.background_work.list.request', { agentId })
      .then((p) => {
        if (sessionGen !== sessionAtStart || backgroundLoadGen.get(agentId) !== bgGen) return
        set((s) => ({ background: capAgent({ ...s.background, [agentId]: backgroundOf(p) }, agentId) }))
      })
      .catch(() => {})
  }

  function applySubagentRemovals(parentId: string, ids: readonly string[]): void {
    if (!parentId || !ids.length) return
    const gone = new Set(ids)
    const upserts = subagentPendingUpserts.get(parentId)
    const removals = subagentPendingRemovals.get(parentId)
    for (const id of gone) {
      upserts?.delete(id)
      removals?.add(id)
      const key = subTimelineKey(parentId, id)
      subTimelineLoadGen.delete(key)
      subTimelineInFlight.delete(key)
      subTimelineOrder.delete(key)
    }
    set((s) => {
      const hasParent = parentId in s.subagents
      const nextSubs = hasParent ? removeSubagents(s.subagents[parentId], ids) : undefined
      let nextTimelines = s.subTimelines
      let tlChanged = false
      for (const id of gone) {
        const key = subTimelineKey(parentId, id)
        if (key in nextTimelines) {
          if (!tlChanged) {
            nextTimelines = { ...nextTimelines }
            tlChanged = true
          }
          delete nextTimelines[key]
        }
      }
      if (!hasParent && !tlChanged) return s
      return {
        ...(hasParent ? { subagents: { ...s.subagents, [parentId]: nextSubs! } } : {}),
        ...(tlChanged ? { subTimelines: nextTimelines } : {}),
      }
    })
    options.onSubagentsRemoved?.(parentId, gone)
  }

  async function deleteSubagent(parentId: string, subagentId: string, force = false): Promise<boolean> {
    const activeSession = session
    if (!activeSession) return false
    try {
      const res = await activeSession.client.request('agent.provider_subagents.delete.request', {
        parentAgentId: parentId,
        subagentId,
        force,
      })
      const deleted = Array.isArray(res?.deletedIds) ? nonEmptyIds(res.deletedIds) : [subagentId]
      applySubagentRemovals(parentId, deleted)
      options.notify(t('Sub-agent removed'))
      return true
    } catch (error) {
      failed(t('Could not remove sub-agent'))(error)
      return false
    }
  }

  async function cleanupSettledSubagents(parentId: string): Promise<number> {
    const activeSession = session
    if (!activeSession) return 0
    try {
      const res = await activeSession.client.request('agent.provider_subagents.delete.request', {
        parentAgentId: parentId,
        all: true,
      })
      const deleted = nonEmptyIds(res?.deletedIds)
      if (deleted.length > 0) {
        applySubagentRemovals(parentId, deleted)
        options.notify(tf(deleted.length === 1 ? 'Removed {} sub-agent' : 'Removed {} sub-agents', deleted.length))
      }
      return deleted.length
    } catch (error) {
      failed(t('Could not remove sub-agent'))(error)
      return 0
    }
  }

  const stopBackground = (agentId: string, itemId: string, stopToken: string): void => {
    session?.client
      .request('agent.background_work.stop.request', { agentId, itemId, stopToken })
      .then(() => options.notify(t('Asked to stop')))
      .catch(failed(t('Could not stop it')))
  }

  function pruneSubTimelines(map: Record<string, SubTimeline>, activeKey?: string): Record<string, SubTimeline> {
    const keys = Object.keys(map)
    if (keys.length <= maxSubTimelines) return map
    const untracked = keys.filter((key) => !subTimelineOrder.has(key))
    if (untracked.length > 0) {
      const existing = [...subTimelineOrder]
      subTimelineOrder.clear()
      for (const key of untracked) subTimelineOrder.add(key)
      for (const key of existing) subTimelineOrder.add(key)
    }
    const keepKey = options.keepSubTimelineKey?.()
    let next: Record<string, SubTimeline> | null = null
    let remaining = keys.length
    for (const key of [...subTimelineOrder]) {
      if (remaining <= maxSubTimelines) break
      if (!(key in map)) {
        subTimelineOrder.delete(key)
        continue
      }
      if (
        subWatchCounts.has(key) ||
        (keepKey !== undefined && key === keepKey) ||
        (activeKey !== undefined && key === activeKey)
      ) {
        continue
      }
      if (!next) next = { ...map }
      delete next[key]
      subTimelineOrder.delete(key)
      subTimelineLoadGen.delete(key)
      subTimelineInFlight.delete(key)
      remaining -= 1
    }
    return next ?? map
  }

  function evictSubTimelines(): void {
    const cur = get().subTimelines
    const pruned = pruneSubTimelines(cur)
    if (pruned !== cur) set({ subTimelines: pruned })
  }

  function watchSubTimeline(parentId: string, id: string): () => void {
    const key = subTimelineKey(parentId, id)
    const gen = sessionGen
    subWatchCounts.set(key, (subWatchCounts.get(key) ?? 0) + 1)
    touchSubTimeline(key)
    let released = false
    return () => {
      if (released || gen !== sessionGen) return
      released = true
      const cur = subWatchCounts.get(key) ?? 0
      if (cur <= 1) {
        subWatchCounts.delete(key)
        evictSubTimelines()
      } else {
        subWatchCounts.set(key, cur - 1)
      }
    }
  }

  async function loadSubTimeline(parentId: string, id: string, quiet = false): Promise<void> {
    const activeSession = session
    if (!activeSession) return
    const key = subTimelineKey(parentId, id)
    if (quiet && subTimelineInFlight.has(key)) return
    const sessionAtStart = sessionGen
    const gen = (subTimelineLoadGen.get(key) ?? 0) + 1
    subTimelineLoadGen.set(key, gen)
    subTimelineInFlight.add(key)
    touchSubTimeline(key)
    if (!quiet) {
      set((s) => ({
        subTimelines: pruneSubTimelines(
          {
            ...s.subTimelines,
            [key]: { items: s.subTimelines[key]?.items ?? [], loading: true },
          },
          key,
        ),
      }))
    }
    try {
      const p =
        (await activeSession.client.request('agent.provider_subagents.timeline.get.request', {
          parentAgentId: parentId,
          subagentId: id,
          direction: 'tail',
          limit: 300,
        })) ?? {}
      if (sessionGen !== sessionAtStart || subTimelineLoadGen.get(key) !== gen) return
      const rows = (Array.isArray(p.rows) ? p.rows : Array.isArray(p.entries) ? p.entries : []) as Json[]
      const items = mergeSubTimelineItems(settled(rows.map((e) => itemOf(e.item ?? e)).filter((i): i is Item => !!i)))
      touchSubTimeline(key)
      set((s) => ({ subTimelines: pruneSubTimelines({ ...s.subTimelines, [key]: { items, loading: false } }, key) }))
    } catch (error) {
      if (sessionGen !== sessionAtStart || subTimelineLoadGen.get(key) !== gen) return
      touchSubTimeline(key)
      set((s) => ({
        subTimelines: pruneSubTimelines(
          {
            ...s.subTimelines,
            [key]: { items: s.subTimelines[key]?.items ?? [], loading: false, error: (error as Error).message },
          },
          key,
        ),
      }))
    } finally {
      if (sessionGen === sessionAtStart && subTimelineLoadGen.get(key) === gen) subTimelineInFlight.delete(key)
    }
  }

  function pruneAgents(agentIds: Iterable<string>): void {
    const removed = new Set<string>(agentIds)
    if (removed.size === 0) return
    const before = get()
    const removedSubs = new Set<string>()
    for (const id of removed) {
      subagentLoadGen.delete(id)
      subagentPendingUpserts.delete(id)
      subagentPendingRemovals.delete(id)
      backgroundLoadGen.delete(id)
      edits.delete(id)
      for (const request of immediate) if (request.agentId === id) immediate.delete(request)
      for (const q of before.queues[id] ?? []) sendingQueued.delete(q.id)
      for (const sub of before.subagents[id] ?? []) {
        removedSubs.add(sub.id)
        removedSubs.add(subTimelineKey(id, sub.id))
      }
    }
    const matchesSubTimeline = (key: string): boolean => {
      const sep = key.indexOf(':')
      const prefix = sep > 0 ? key.slice(0, sep) : ''
      return removedSubs.has(key) || (prefix !== '' && removed.has(prefix))
    }
    const pruneCollection = (c: { keys(): IterableIterator<string>; delete(k: string): boolean }) => {
      for (const key of Array.from(c.keys())) {
        if (matchesSubTimeline(key)) c.delete(key)
      }
    }
    pruneCollection(subTimelineLoadGen)
    pruneCollection(subTimelineInFlight)
    pruneCollection(subTimelineOrder)
    pruneCollection(subWatchCounts)

    try {
      options.onAgentsPruned?.(removed)
    } finally {
      set((s) => {
        const [subagents, subChanged] = dropKeys(s.subagents, removed)
        const [background, bgChanged] = dropKeys(s.background, removed)
        const [commands, cmdChanged] = dropKeys(s.commands, removed)
        const [queues, qChanged] = dropKeys(s.queues, removed)
        const [held, heldChanged] = dropKeys(s.held, removed)
        const [attachments, attChanged] = dropKeys(s.attachments, removed)
        let subTimelines = s.subTimelines
        let subTlChanged = false
        for (const key of Object.keys(subTimelines)) {
          if (matchesSubTimeline(key)) {
            if (!subTlChanged) {
              subTimelines = { ...subTimelines }
              subTlChanged = true
            }
            delete subTimelines[key]
          }
        }
        if (!subChanged && !bgChanged && !cmdChanged && !qChanged && !heldChanged && !attChanged && !subTlChanged) {
          return s
        }
        return {
          ...(subChanged ? { subagents } : {}),
          ...(bgChanged ? { background } : {}),
          ...(cmdChanged ? { commands } : {}),
          ...(qChanged ? { queues } : {}),
          ...(heldChanged ? { held } : {}),
          ...(attChanged ? { attachments } : {}),
          ...(subTlChanged ? { subTimelines } : {}),
        }
      })
    }
  }

  function onSessionBind(fn: () => void): () => void {
    sessionBindListeners.add(fn)
    return () => {
      sessionBindListeners.delete(fn)
    }
  }

  function bindSession(next: Session | null): void {
    unbindSession?.()
    unbindSession = null
    session = next
    sessionGen += 1
    suggestSeq += 1
    for (const id of Array.from(uploads.keys())) resolvePendingUpload(id, { error: t('Not connected') })
    sendingQueued.clear()
    immediate.clear()
    sentSnapshots = new WeakSet()
    askingCommands.clear()
    subagentLoadGen.clear()
    subagentPendingUpserts.clear()
    subagentPendingRemovals.clear()
    backgroundLoadGen.clear()
    subTimelineLoadGen.clear()
    subTimelineInFlight.clear()
    subWatchCounts.clear()
    subTimelineOrder.clear()
    for (const fn of sessionBindListeners) {
      try {
        fn()
      } catch {}
    }
    set({ commands: {}, suggestions: null, subagents: {}, subTimelines: {}, background: {} })
    if (!next) return
    const offs = [
      next.onServiceEvent('file.upload.response', (payload) => {
        const id = typeof payload.requestId === 'string' ? payload.requestId : ''
        const file = payload.file
        resolvePendingUpload(
          id,
          file && typeof file === 'object'
            ? { file: file as Json }
            : { error: String(payload.error ?? t('Upload failed')) },
        )
      }),
      next.onServiceEvent('rpc_error', (payload) => {
        const id = typeof payload.requestId === 'string' ? payload.requestId : ''
        resolvePendingUpload(id, { error: String(payload.error ?? t('Upload failed')) })
      }),
      next.onServiceEvent('agent.provider_subagents.update', (payload) => {
        if (payload.kind === 'remove') {
          const parentId = typeof payload.parentAgentId === 'string' ? payload.parentAgentId : ''
          applySubagentRemovals(parentId, nonEmptyIds(payload.subagentIds))
          return
        }
        if (payload.kind !== 'upsert') return
        const sub = subagentOf(payload.subagent)
        if (!sub?.parentId) return
        subagentPendingRemovals.get(sub.parentId)?.delete(sub.id)
        subagentPendingUpserts.get(sub.parentId)?.set(sub.id, sub)
        set((s) => ({
          subagents: capAgent(
            { ...s.subagents, [sub.parentId]: upsertSubagent(s.subagents[sub.parentId], sub) },
            sub.parentId,
          ),
        }))
        const key = subTimelineKey(sub.parentId, sub.id)
        if (subWatchCounts.has(key) || options.keepSubTimelineKey?.() === key) {
          void loadSubTimeline(sub.parentId, sub.id, true)
        }
      }),
      next.onServiceEvent('agent.background_work.update', (payload) => {
        const agentId = typeof payload.agentId === 'string' ? payload.agentId : ''
        if (!agentId) return
        backgroundLoadGen.set(agentId, (backgroundLoadGen.get(agentId) ?? 0) + 1)
        set((s) => ({ background: capAgent({ ...s.background, [agentId]: backgroundOf(payload) }, agentId) }))
      }),
      next.store.subscribe((s, prev) => {
        if (s.agents !== prev.agents) {
          const pruned: string[] = []
          for (const [id, before] of Object.entries(prev.agents)) {
            const after = s.agents[id]
            if (!after || (pruneArchived && s.loaded && after.archived && !before.archived)) pruned.push(id)
          }
          if (pruned.length > 0) pruneAgents(pruned)
          flushQueues()
        }
      }),
    ]
    unbindSession = () => {
      for (const off of offs) off()
    }
  }

  store.subscribe((s, prev) => {
    if (s.queues !== prev.queues) {
      for (const id of edits.keys()) if (!s.queues[id]?.length) edits.delete(id)
    }
    if (s.queues !== prev.queues || s.held !== prev.held) flushQueues()
  })

  return {
    store,
    getSession: () => session,
    bindSession,
    onSessionBind,
    attachmentsOf,
    patchAttachments,
    removeAttachment,
    clearAttachments,
    putAttachments,
    uploading,
    payloadOf,
    uploadFileBytes,
    isUploadInFlight,
    markOrphanedUploadsFailed,
    deliver,
    sendQueued,
    sendOrQueue,
    takeQueuedForEdit,
    setSendNextAs,
    removeFromQueue,
    holdQueue,
    flushQueues,
    commandsKey,
    loadCommands,
    suggestFiles,
    rewind,
    fork,
    loadAgentWork,
    applySubagentRemovals,
    deleteSubagent,
    cleanupSettledSubagents,
    stopBackground,
    watchSubTimeline,
    loadSubTimeline,
    pruneAgents,
  }
}
