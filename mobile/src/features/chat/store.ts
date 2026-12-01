// The conversation's own state on the phone, as the Mac app keeps it
// (desktop/src/renderer/src/features/conversation/store.ts): what waits in
// each composer (pictures, files), the queue for a turn's end, slash
// commands and `@` suggestions, sub-agents and background work. The rules
// themselves are @aries/core/conversation's.

import { create } from 'zustand'
import {
  type BackgroundItem,
  backgroundOf,
  commandsOf,
  enqueue,
  fileFrames,
  type ImageInput,
  type Queued,
  type RewindMode,
  removeQueued,
  type SlashCommand,
  type Subagent,
  type Suggestion,
  subagentOf,
  suggestionsOf,
  takeNext,
  textToSend,
  UPLOAD_LIMIT,
  uniqueBy,
  uploadName,
  upsertSubagent,
} from '@aries/core/conversation'
import { type Agent, isRunning } from '@aries/core/model'
import type { Session } from '@aries/core/session'
import { uuid } from '@aries/core/session'
import { applyLive, type Item, itemOf, settled } from '@aries/core/timeline'
import { t, tf } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { keepPictures } from '@/lib/pictures'

type Json = Record<string, unknown>

export type SendBehavior = 'steer' | 'interrupt' | 'queue'

export type Attachment =
  | { id: string; kind: 'image'; name: string; mime: string; data: string; uri: string }
  | {
      id: string
      kind: 'file'
      name: string
      mime: string
      size: number
      status: 'uploading' | 'ready' | 'failed'
      /** The service's record of it, once uploaded. */
      file?: Json
      /** A fork's conversation, carried to the new agent. */
      context?: boolean
    }

export interface SubTimeline {
  items: Item[]
  loading: boolean
  error?: string
}

interface ChatState {
  /** By composer key: an agent's id, or `new:<workspace>`. */
  attachments: Record<string, Attachment[]>
  /** What is typed and not sent, by the same key. */
  drafts: Record<string, string>
  queues: Record<string, Queued[]>
  /** Queues waiting after a stop: nothing is sent until one is. */
  held: Record<string, boolean>
  /** How the next message goes while the agent works, chosen for it alone. */
  sendNextAs: SendBehavior | null
  commands: Record<string, SlashCommand[] | 'loading'>
  suggestions: { cwd: string; query: string; entries: Suggestion[] } | null
  subagents: Record<string, Subagent[]>
  subTimelines: Record<string, SubTimeline>
  background: Record<string, BackgroundItem[]>
}

export const useChat = create<ChatState>(() => ({
  attachments: {},
  drafts: {},
  queues: {},
  held: {},
  sendNextAs: null,
  commands: {},
  suggestions: null,
  subagents: {},
  subTimelines: {},
  background: {},
}))

const set = useChat.setState
const get = useChat.getState

let session: Session | null = null
/** How a message goes while the agent works, as Settings says (set by the settings store). */
let defaultBehavior: () => SendBehavior = () => 'steer'
export const setDefaultBehavior = (fn: () => SendBehavior) => {
  defaultBehavior = fn
}

const failed = (what: string) => (error: unknown) => notify(`${what}: ${(error as Error).message}`, 'error')

// ---------------------------------------------------------------------------
// Attachments

export const attachmentsOf = (key: string): Attachment[] => get().attachments[key] ?? []

function patchAttachments(key: string, patch: (list: Attachment[]) => Attachment[]): void {
  set((s) => ({ attachments: { ...s.attachments, [key]: patch(s.attachments[key] ?? []) } }))
}

export const removeAttachment = (key: string, id: string) => patchAttachments(key, (list) => list.filter((a) => a.id !== id))
export const clearAttachments = (key: string) => set((s) => ({ attachments: { ...s.attachments, [key]: [] } }))
export const setDraft = (key: string, text: string) => set((s) => ({ drafts: { ...s.drafts, [key]: text } }))

/** A picture picked or taken (base64, as the service takes it). */
export function addImage(key: string, image: { name: string; mime: string; data: string; uri: string }): void {
  patchAttachments(key, (list) => [...list, { id: uuid(), kind: 'image', ...image, name: uploadName(image.name) }])
}

const uploads = new Map<string, (result: { file?: Json; error?: string }) => void>()

/** A file picked: uploaded to the service (the request, then its bytes in binary frames under its id). */
export async function addFile(key: string, file: { name: string; mime: string; bytes: Uint8Array }): Promise<void> {
  const id = uuid()
  const name = uploadName(file.name)
  const mark = (patch: Partial<Extract<Attachment, { kind: 'file' }>>) =>
    patchAttachments(key, (list) => list.map((a) => (a.id === id && a.kind === 'file' ? { ...a, ...patch } : a)))
  if (file.bytes.length > UPLOAD_LIMIT) {
    notify(tf('“{}” is too large to attach', name), 'error')
    return
  }
  patchAttachments(key, (list) => [...list, { id, kind: 'file', name, mime: file.mime, size: file.bytes.length, status: 'uploading' }])
  const client = session?.client
  if (!client || client.state.status !== 'open') {
    mark({ status: 'failed' })
    notify(tf('Could not upload “{}”: {}', name, t('Not connected')), 'error')
    return
  }
  const modifiedAt = new Date().toISOString()
  const result = await new Promise<{ file?: Json; error?: string }>((resolve) => {
    uploads.set(id, resolve)
    setTimeout(() => {
      if (uploads.delete(id)) resolve({ error: 'The upload timed out' })
    }, 120_000)
    client.send('file.upload.request', { requestId: id, fileName: name, mimeType: file.mime, size: file.bytes.length, modifiedAt })
    for (const frame of fileFrames(id, name, file.mime, modifiedAt, file.bytes)) client.sendBinary(frame)
  })
  if (!attachmentsOf(key).some((a) => a.id === id)) return
  if (result.file) mark({ status: 'ready', file: result.file })
  else {
    mark({ status: 'failed' })
    notify(tf('Could not upload “{}”: {}', name, result.error ?? ''), 'error')
  }
}

export const uploading = (key: string): boolean => attachmentsOf(key).some((a) => a.kind === 'file' && a.status === 'uploading')

function payloadOf(list: Attachment[]): { images: ImageInput[]; attachments: Json[] } {
  return {
    images: list.flatMap((a) => (a.kind === 'image' ? [{ name: a.name, mime: a.mime, data: a.data }] : [])),
    attachments: list.flatMap((a) => (a.kind === 'file' && a.status === 'ready' && a.file ? [a.file] : [])),
  }
}

const imagesJson = (images: ImageInput[]): Json[] =>
  images.map((i) => ({ data: i.data, mimeType: i.mime, name: i.name.replace(/[[\]\n]/g, ' ').trim() }))

// ---------------------------------------------------------------------------
// Sending

/** Sends to a conversation now, carrying what it carries. */
export function deliver(agentId: string, text: string, images: ImageInput[], attachments: Json[], behavior?: 'steer' | 'interrupt'): Promise<boolean> {
  const messageId = uuid()
  // The service keeps the words alone: the bubble's pictures are kept here.
  keepPictures(messageId, images)
  return (
    session?.sendMessage(agentId, textToSend(text, images), { messageId, images: imagesJson(images), attachments, activeTurnBehavior: behavior }) ??
    Promise.resolve(false)
  )
}

/**
 * The composer's message to an agent, the way the setting (or the choice
 * for this one message) says while it works: into the turn, stopping it
 * first, or queued for its end. Returns whether it went.
 */
export function sendFromComposer(agent: Agent, text: string): boolean {
  const key = agent.id
  const list = attachmentsOf(key)
  if (!text.trim() && list.length === 0) return false
  if (uploading(key)) {
    notify('Wait for the files to finish uploading')
    return false
  }
  const { images, attachments } = payloadOf(list)
  const behavior = get().sendNextAs ?? defaultBehavior()
  set((s) => ({ sendNextAs: null, held: { ...s.held, [key]: false } }))
  clearAttachments(key)
  setDraft(key, '')
  const running = isRunning(agent)
  // One waiting on a permission would never end its turn: it is not queued.
  if (running && behavior === 'queue' && agent.pending.length === 0) {
    set((s) => ({ queues: { ...s.queues, [key]: enqueue(s.queues[key], { id: uuid(), text: text.trim(), images, attachments }) } }))
    return true
  }
  void deliver(agent.id, text, images, attachments, running ? (behavior === 'steer' ? 'steer' : 'interrupt') : undefined)
  return true
}

/** What a new agent's first message carries from composer `key`; null while a file uploads or with nothing to send. */
export function firstMessage(key: string, text: string): { prompt: string; images: Json[]; attachments: Json[] } | null {
  const list = attachmentsOf(key)
  if (!text.trim() && list.length === 0) return null
  if (uploading(key)) {
    notify('Wait for the files to finish uploading')
    return null
  }
  const { images, attachments } = payloadOf(list)
  const prompt = textToSend(text, images) || (attachments.length ? 'Read the attached file first, then wait for what I ask next.' : '')
  return { prompt, images: imagesJson(images), attachments }
}

export const setSendNextAs = (behavior: SendBehavior | null) => set({ sendNextAs: behavior })

export const removeFromQueue = (agentId: string, id: string) =>
  set((s) => ({ queues: { ...s.queues, [agentId]: removeQueued(s.queues[agentId], id) } }))

/** A queued message back in the composer, to be changed and sent again; its text. */
export function editQueued(agentId: string, id: string): string | undefined {
  const item = get().queues[agentId]?.find((q) => q.id === id)
  if (!item) return undefined
  removeFromQueue(agentId, id)
  patchAttachments(agentId, (list) => [
    ...list,
    ...item.images.map((i) => ({ id: uuid(), kind: 'image' as const, name: i.name, mime: i.mime, data: i.data, uri: `data:${i.mime};base64,${i.data}` })),
    ...item.attachments.map((f) => ({
      id: uuid(),
      kind: 'file' as const,
      name: String(f.fileName ?? 'file'),
      mime: String(f.mimeType ?? ''),
      size: Number(f.size ?? 0),
      status: 'ready' as const,
      file: f,
    })),
  ])
  setDraft(agentId, item.text)
  return item.text
}

/** A queued message sent into the turn now. */
export function steerNow(agent: Agent, id: string): void {
  const item = get().queues[agent.id]?.find((q) => q.id === id)
  if (!item) return
  removeFromQueue(agent.id, id)
  void deliver(agent.id, item.text, item.images, item.attachments, isRunning(agent) ? 'steer' : undefined)
}

export const holdQueue = (agentId: string, held: boolean) => set((s) => ({ held: { ...s.held, [agentId]: held } }))

const flushing = new Set<string>()

/** Sends each agent's next queued message once its turn has ended. */
function flushQueues(): void {
  const { queues, held } = get()
  const agents = session?.store.getState().agents ?? {}
  for (const [agentId, list] of Object.entries(queues)) {
    const agent = agents[agentId]
    if (!list.length || !agent || held[agentId] || flushing.has(agentId)) continue
    if (isRunning(agent) || agent.pending.length > 0) continue
    const [next, rest] = takeNext(list)
    if (!next) continue
    flushing.add(agentId)
    set((s) => ({ queues: { ...s.queues, [agentId]: rest } }))
    void deliver(agentId, next.text, next.images, next.attachments).finally(() => flushing.delete(agentId))
  }
}

useChat.subscribe((s, prev) => {
  if (s.queues !== prev.queues || s.held !== prev.held) flushQueues()
})

// ---------------------------------------------------------------------------
// Slash commands and mentions

export function loadCommands(agentId: string): void {
  const known = get().commands[agentId]
  if (known === 'loading' || (known && known.length) || !session) return
  set((s) => ({ commands: { ...s.commands, [agentId]: 'loading' } }))
  session.client
    .request('list_commands_request', { agentId }, 60_000)
    .then((p) => set((s) => ({ commands: { ...s.commands, [agentId]: commandsOf(p) } })))
    .catch(() => set((s) => ({ commands: { ...s.commands, [agentId]: [] } })))
}

let asked = 0

/** Files and folders under `cwd` that match `query`, for an `@` mention. */
export function suggestFiles(cwd: string, query: string): void {
  const seq = ++asked
  session?.client
    .request('directory_suggestions_request', { query, cwd, includeFiles: true, includeDirectories: true, limit: 12 })
    .then((p) => {
      if (seq === asked) set({ suggestions: { cwd, query, entries: suggestionsOf(p) } })
    })
    .catch(() => {
      if (seq === asked) set({ suggestions: { cwd, query, entries: [] } })
    })
}

// ---------------------------------------------------------------------------
// Rewind and fork

export async function rewind(agentId: string, messageId: string, mode: RewindMode): Promise<boolean> {
  try {
    await session?.client.request('agent.rewind.request', { agentId, messageId, mode }, 120_000)
    notify(mode === 'files' ? 'Files rewound' : 'Rewound')
    return true
  } catch (error) {
    failed('Rewind failed')(error)
    return false
  }
}

/** The conversation, as a file a new agent in the same workspace is given to read: the draft's key, or null. */
export async function fork(agent: Agent): Promise<string | null> {
  if (!agent.workspaceId || !session) return null
  try {
    const payload = await session.client.request('agent.fork_context.request', { agentId: agent.id })
    const file = payload.attachment
    if (!file || typeof file !== 'object') {
      notify('Nothing to fork yet')
      return null
    }
    const key = `new:${agent.workspaceId}`
    patchAttachments(key, (list) => [
      ...list.filter((a) => !(a.kind === 'file' && a.context)),
      { id: uuid(), kind: 'file', name: agent.title, mime: 'text/markdown', size: Number((file as Json).size ?? 0), status: 'ready', file: file as Json, context: true },
    ])
    return key
  } catch (error) {
    failed('Fork failed')(error)
    return null
  }
}

// ---------------------------------------------------------------------------
// Sub-agents and background work

export function loadAgentWork(agentId: string): void {
  session?.client
    .request('agent.provider_subagents.list.request', { parentAgentId: agentId })
    .then((p) => {
      const list = uniqueBy(Array.isArray(p.subagents) ? p.subagents.map(subagentOf).filter((s): s is Subagent => !!s) : [], (s) => s.id)
      set((s) => ({ subagents: { ...s.subagents, [agentId]: list } }))
    })
    .catch(() => {})
  session?.client
    .request('agent.background_work.list.request', { agentId })
    .then((p) => set((s) => ({ background: { ...s.background, [agentId]: backgroundOf(p) } })))
    .catch(() => {})
}

export function stopBackground(agentId: string, itemId: string, stopToken: string): void {
  session?.client
    .request('agent.background_work.stop.request', { agentId, itemId, stopToken })
    .then(() => notify('Asked to stop'))
    .catch(failed('Could not stop it'))
}

export async function loadSubTimeline(parentId: string, id: string, quiet = false): Promise<void> {
  if (!quiet) set((s) => ({ subTimelines: { ...s.subTimelines, [id]: { items: s.subTimelines[id]?.items ?? [], loading: true } } }))
  try {
    const p = (await session?.client.request('agent.provider_subagents.timeline.get.request', { parentAgentId: parentId, subagentId: id, direction: 'tail', limit: 300 })) ?? {}
    const rows = (Array.isArray(p.rows) ? p.rows : Array.isArray(p.entries) ? p.entries : []) as Json[]
    let items = settled(rows.map((e) => itemOf(e.item ?? e)).filter((i): i is Item => !!i))
    items = items.reduce<Item[]>((out, item) => (item.kind === 'assistant' || item.kind === 'reasoning' ? applyLive(out, item) : [...out, item]), [])
    set((s) => ({ subTimelines: { ...s.subTimelines, [id]: { items, loading: false } } }))
  } catch (error) {
    set((s) => ({ subTimelines: { ...s.subTimelines, [id]: { items: s.subTimelines[id]?.items ?? [], loading: false, error: (error as Error).message } } }))
  }
}

// ---------------------------------------------------------------------------
// The session in use

/** Listens to `next` (the session of the host in use): uploads answered, sub-agents and background work, queues sent at a turn's end. */
export function bindSession(next: Session | null): void {
  session = next
  set({ commands: {}, suggestions: null, subagents: {}, subTimelines: {}, background: {} })
  if (!next) return
  next.onServiceEvent('file.upload.response', (payload) => {
    const id = typeof payload.requestId === 'string' ? payload.requestId : ''
    const done = uploads.get(id)
    if (!done) return
    uploads.delete(id)
    const file = payload.file
    done(file && typeof file === 'object' ? { file: file as Json } : { error: String(payload.error ?? 'Upload failed') })
  })
  next.onServiceEvent('rpc_error', (payload) => {
    const id = typeof payload.requestId === 'string' ? payload.requestId : ''
    const done = uploads.get(id)
    if (!done) return
    uploads.delete(id)
    done({ error: String(payload.error ?? 'Upload failed') })
  })
  next.onServiceEvent('agent.provider_subagents.update', (payload) => {
    if (payload.kind !== 'upsert') return
    const sub = subagentOf(payload.subagent)
    if (!sub?.parentId) return
    set((s) => ({ subagents: { ...s.subagents, [sub.parentId]: upsertSubagent(s.subagents[sub.parentId], sub) } }))
    if (get().subTimelines[sub.id]) void loadSubTimeline(sub.parentId, sub.id, true)
  })
  next.onServiceEvent('agent.background_work.update', (payload) => {
    const agentId = typeof payload.agentId === 'string' ? payload.agentId : ''
    if (agentId) set((s) => ({ background: { ...s.background, [agentId]: backgroundOf(payload) } }))
  })
  next.store.subscribe((s, prev) => {
    if (s.agents !== prev.agents) flushQueues()
  })
}

// ---------------------------------------------------------------------------
// Archive, with a way back

/** Archives the conversation and says so, with Undo on the notice: the service restores it (with its workspace). */
export async function archiveWithUndo(agentId: string): Promise<boolean> {
  const s = session
  if (!s) return false
  const ok = await s.archiveAgent(agentId)
  if (ok)
    notify('Archived', 'info', {
      label: 'Undo',
      run: () =>
        void s.client.request('refresh_agent_request', { agentId, restore: true }).catch((error: unknown) => failed('Could not restore the conversation')(error)),
    })
  return ok
}
