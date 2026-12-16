// The conversation area's own state and what changes it: what waits in
// each composer (pictures, files), the queue of messages for a turn's end,
// the agents' slash commands, sub-agents and background work, and the
// pictures and files of messages sent from here (the service's record of
// a message keeps its text alone).

import { create } from 'zustand'
import { t, tf } from '@/i18n'
import { type Agent, isRunning } from '@aries/core/model'
import { type Item, settled, itemOf } from '@aries/core/timeline'
import { type SendBehavior, useSettings } from '@/store/settings'
import { notesOf, quotesOf, takeNotes, takeQuotes } from '../timeline/store'
import { withNotes, withQuotes } from '@aries/core/text'
import {
  client,
  cutTimeline,
  draftAgent,
  failed,
  isNewComposer,
  notify,
  onServiceEvent,
  sendMessage,
  useApp,
} from '@/store/app'
import { isMainWindow } from '@/lib/window'
import { share } from '@/store/share'
import {
  backgroundOf,
  type BackgroundItem,
  commandsOf,
  enqueue,
  fileFrames,
  type ImageInput,
  isImageMime,
  type Queued,
  removeQueued,
  type RewindMode,
  type SlashCommand,
  type Subagent,
  subagentOf,
  type Suggestion,
  suggestionsOf,
  takeNext,
  textToSend,
  UPLOAD_LIMIT,
  readableName,
  uniqueBy,
  upsertSubagent,
} from '@aries/core/conversation'

type Json = Record<string, unknown>

export type Attachment =
  | { id: string; kind: 'image'; name: string; mime: string; data: string; url: string }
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

/** What a message sent from here carried, for its bubble. */
export interface Sent {
  /** Small pictures (data URLs) for the bubble. */
  thumbs: string[]
  /** The pictures whole, while this window lasts (after a restart: none; they are read from disk). */
  images: string[]
  imageNames: string[]
  files: string[]
}

export interface SubTimeline {
  items: Item[]
  loading: boolean
  error?: string
}

interface ConversationState {
  /** By composer key: an agent's id, `new:<workspace>`, `new`. */
  attachments: Record<string, Attachment[]>
  queues: Record<string, Queued[]>
  /** Queues waiting after Esc stopped the turn: nothing is sent until one is. */
  held: Record<string, boolean>
  /** How the next message goes while the agent works, chosen for it alone. */
  sendNextAs: SendBehavior | null
  /** By agent id, or `provider|cwd` for a new agent. */
  commands: Record<string, SlashCommand[] | 'loading'>
  suggestions: { cwd: string; query: string; entries: Suggestion[] } | null
  subagents: Record<string, Subagent[]>
  subTimelines: Record<string, SubTimeline>
  /** The sub-agent shown in place of its parent's conversation. */
  openSub: { parentId: string; id: string } | null
  background: Record<string, BackgroundItem[]>
  /** By message id, and by text for rows the service sent back without one. */
  sent: Record<string, Sent>
  sentByText: Record<string, Sent>
  /** Claude Code sessions that run in the background on this Mac. */
  elsewhere: string[]
}

const SENT_KEY = 'aries.sentPictures'
/** How many sent messages' pictures are kept in memory and between runs. */
const SENT_KEPT = 80
/** Maximum number of sub-agent timelines retained in renderer memory. */
const MAX_SUB_TIMELINES = 20

/** Trims a Record to at most `max` most-recently-inserted entries (preserving `keepKey` if given). */
export function capRecord<T>(record: Record<string, T>, max: number, keepKey?: string): Record<string, T> {
  const keys = Object.keys(record)
  if (keys.length <= max) return record
  let excess = keys.length - max
  const next = { ...record }
  for (const k of keys) {
    if (excess <= 0) break
    if (keepKey !== undefined && k === keepKey) continue
    delete next[k]
    excess -= 1
  }
  return next
}

/** Keeps `sent` and `sentByText` bounded to at most `max` recent entries in memory. */
export function pruneSentCache(
  sent: Record<string, Sent>,
  sentByText: Record<string, Sent>,
  max = SENT_KEPT,
): { sent: Record<string, Sent>; sentByText: Record<string, Sent> } {
  const nextSent = capRecord(sent, max)
  if (nextSent === sent && Object.keys(sentByText).length <= max) return { sent, sentByText }
  const kept = new Set(Object.values(nextSent))
  const filteredByText: Record<string, Sent> = {}
  for (const [text, entry] of Object.entries(sentByText)) {
    if (kept.has(entry)) filteredByText[text] = entry
  }
  return { sent: nextSent, sentByText: capRecord(filteredByText, max) }
}

/** Merges consecutive assistant/reasoning delta rows in O(N) on a single output array. */
export function mergeSubTimelineItems(items: Item[]): Item[] {
  const out: Item[] = []
  for (const item of items) {
    const last = out[out.length - 1]
    if (item.kind === 'assistant') {
      if (last?.kind === 'assistant') {
        out[out.length - 1] = { ...last, text: last.text + item.text, at: item.at ?? last.at }
      } else if (item.text.trim()) {
        out.push(item)
      }
    } else if (item.kind === 'reasoning') {
      if (last?.kind === 'reasoning') {
        out[out.length - 1] = { ...last, text: last.text + item.text }
      } else {
        out.push(item)
      }
    } else {
      out.push(item)
    }
  }
  return out
}

function loadSent(): Pick<ConversationState, 'sent' | 'sentByText'> {
  try {
    const saved = JSON.parse(localStorage.getItem(SENT_KEY) ?? '[]') as [string, string, Sent][]
    const sent: Record<string, Sent> = {}
    const sentByText: Record<string, Sent> = {}
    for (const [id, text, s] of saved.slice(-SENT_KEPT)) {
      const entry = { ...s, images: [] }
      sent[id] = entry
      if (text) sentByText[text] = entry
    }
    return pruneSentCache(sent, sentByText, SENT_KEPT)
  } catch {
    return { sent: {}, sentByText: {} }
  }
}

export const useConversation = create<ConversationState>(() => ({
  attachments: {},
  queues: {},
  held: {},
  sendNextAs: null,
  commands: {},
  suggestions: null,
  subagents: {},
  subTimelines: {},
  openSub: null,
  background: {},
  elsewhere: [],
  ...loadSent(),
}))

const set = useConversation.setState
const get = useConversation.getState

share('composers', useConversation, { keys: ['attachments', 'queues', 'held'], own: isNewComposer })
// What was sent before a window opened it reads from where it is kept.
share('sent', useConversation, { keys: ['sent', 'sentByText'], late: true })

// ---------------------------------------------------------------------------
// Attachments

export function attachmentsOf(key: string): Attachment[] {
  return get().attachments[key] ?? []
}

function patchAttachments(key: string, patch: (list: Attachment[]) => Attachment[]): void {
  set((s) => ({ attachments: { ...s.attachments, [key]: patch(s.attachments[key] ?? []) } }))
}

export function removeAttachment(key: string, id: string): void {
  patchAttachments(key, (list) => list.filter((a) => a.id !== id))
}

export function clearAttachments(key: string): void {
  set((s) => {
    const { [key]: _gone, ...attachments } = s.attachments
    return { attachments }
  })
}

export function putAttachments(key: string, list: Attachment[]): void {
  patchAttachments(key, (now) => [...now, ...list])
}

/** Pictures the model takes inline: larger ones go as files. */
const IMAGE_INLINE_MAX = 5 * 1024 * 1024

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'))
    reader.readAsDataURL(file)
  })
}

/** The names of composer `key`'s attachments. */
const namesIn = (key: string): string[] => (useConversation.getState().attachments[key] ?? []).map((a) => a.name)

/** Files dropped, pasted or picked: pictures go with the message, anything else is uploaded. */
export async function addFiles(key: string, files: File[]): Promise<void> {
  for (const file of files) {
    const mime = file.type || 'application/octet-stream'
    if (isImageMime(mime) && file.size <= IMAGE_INLINE_MAX) {
      let url: string
      try {
        url = await readAsDataUrl(file)
      } catch (error) {
        notify(tf('Could not upload “{}”: {}', file.name, (error as Error).message), 'error')
        continue
      }
      const ext = mime.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png'
      const name = readableName(file.name || `.${ext}`, 'image', namesIn(key))
      patchAttachments(key, (list) => [
        ...list,
        { id: crypto.randomUUID(), kind: 'image', name, mime, data: url.slice(url.indexOf(',') + 1), url },
      ])
      continue
    }
    void upload(key, file)
  }
}

const uploads = new Map<string, (result: { file?: Json; error?: string }) => void>()

onServiceEvent('file.upload.response', (payload) => {
  const id = typeof payload.requestId === 'string' ? payload.requestId : ''
  const done = uploads.get(id)
  if (!done) return
  uploads.delete(id)
  const file = payload.file
  done(file && typeof file === 'object' ? { file: file as Json } : { error: String(payload.error ?? 'Upload failed') })
})
// A refused upload (too large, too many at once) is answered as an error.
onServiceEvent('rpc_error', (payload) => {
  const id = typeof payload.requestId === 'string' ? payload.requestId : ''
  const done = uploads.get(id)
  if (!done) return
  uploads.delete(id)
  done({ error: String(payload.error ?? 'Upload failed') })
})

/** Uploads a file to the service: the request, then its bytes in binary frames under the request's id. */
async function upload(key: string, file: File): Promise<void> {
  const id = crypto.randomUUID()
  const name = readableName(file.name, 'file', namesIn(key))
  const mime = file.type || 'application/octet-stream'
  const chip: Attachment = { id, kind: 'file', name, mime, size: file.size, status: 'uploading' }
  patchAttachments(key, (list) => [...list, chip])
  const mark = (patch: Partial<Extract<Attachment, { kind: 'file' }>>) =>
    patchAttachments(key, (list) => list.map((a) => (a.id === id && a.kind === 'file' ? { ...a, ...patch } : a)))
  if (file.size > UPLOAD_LIMIT) {
    removeAttachment(key, id)
    notify(tf('“{}” is too large to attach', name), 'error')
    return
  }
  if (client.state.status !== 'open') {
    mark({ status: 'failed' })
    notify(tf('Could not upload “{}”: {}', name, t('Not connected')), 'error')
    return
  }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer())
    const modifiedAt = new Date(file.lastModified || Date.now()).toISOString()
    const result = await new Promise<{ file?: Json; error?: string }>((resolve) => {
      uploads.set(id, resolve)
      setTimeout(() => {
        if (uploads.delete(id)) resolve({ error: 'The upload timed out' })
      }, 120_000)
      client.send('file.upload.request', {
        requestId: id,
        fileName: name,
        mimeType: mime,
        size: bytes.length,
        modifiedAt,
      })
      for (const frame of fileFrames(id, name, mime, modifiedAt, bytes)) client.sendBinary(frame)
    })
    if (result.file) mark({ status: 'ready', file: result.file })
    else throw new Error(result.error)
  } catch (error) {
    // Taken away meanwhile: nothing to say.
    if (!attachmentsOf(key).some((a) => a.id === id)) return
    mark({ status: 'failed' })
    notify(tf('Could not upload “{}”: {}', name, (error as Error).message), 'error')
  }
}

// A conversation's own window closing ends its uploads: the composer, which the other windows have too, does not wait
// for them. (One of a window still there says it is ready when it is.)
if (typeof window !== 'undefined' && isMainWindow)
  window.aries?.onWindowClosed?.(() => {
    const lost = (a: Attachment) => a.kind === 'file' && a.status === 'uploading' && !uploads.has(a.id)
    for (const [key, list] of Object.entries(get().attachments))
      if (!isNewComposer(key) && list.some(lost))
        patchAttachments(key, (now) => now.map((a) => (a.kind === 'file' && lost(a) ? { ...a, status: 'failed' } : a)))
  })

export const uploading = (key: string): boolean =>
  attachmentsOf(key).some((a) => a.kind === 'file' && a.status === 'uploading')

/** What the composer's chips send: pictures, and the files the service has. */
export function payloadOf(list: Attachment[]): { images: ImageInput[]; attachments: Json[] } {
  return {
    images: list.flatMap((a) => (a.kind === 'image' ? [{ name: a.name, mime: a.mime, data: a.data }] : [])),
    attachments: list.flatMap((a) => (a.kind === 'file' && a.status === 'ready' && a.file ? [a.file] : [])),
  }
}

export const imagesJson = (images: ImageInput[]): Json[] =>
  images.map((i) => ({ data: i.data, mimeType: i.mime, name: i.name.replace(/[[\]\n]/g, ' ').trim() }))

// ---------------------------------------------------------------------------
// What sent messages carried

/** A small copy of a picture for the bubble, kept between runs. */
function thumbnail(url: string, max = 360): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(img.width * scale))
      canvas.height = Math.max(1, Math.round(img.height * scale))
      canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height)
      resolve(canvas.toDataURL('image/webp', 0.85))
    }
    img.onerror = () => resolve(url)
    img.src = url
  })
}

function saveSent(): void {
  const { sent } = get()
  const entries = Object.entries(sent).slice(-SENT_KEPT)
  const byText = new Map(Object.entries(get().sentByText).map(([text, s]) => [s, text]))
  try {
    localStorage.setItem(
      SENT_KEY,
      JSON.stringify(entries.map(([id, s]) => [id, byText.get(s) ?? '', { ...s, images: [] }])),
    )
  } catch {
    // Full: the pictures show for this run alone.
  }
}

async function keepSent(messageId: string, text: string, images: ImageInput[], files: string[]): Promise<void> {
  if (!images.length && !files.length) return
  const whole = images.map((i) => `data:${i.mime};base64,${i.data}`)
  // On disk too (`~/.aries/sent-pictures`): they show again after a restart.
  if (whole.length) void window.aries?.pictures?.keep(messageId, text, whole).catch(() => {})
  const entry: Sent = { thumbs: whole, images: whole, imageNames: images.map((i) => i.name), files }
  set((s) => {
    const { [messageId]: _oldId, ...restSent } = s.sent
    const { [text]: _oldText, ...restByText } = s.sentByText
    return pruneSentCache({ ...restSent, [messageId]: entry }, { ...restByText, [text]: entry }, SENT_KEPT)
  })
  const thumbs = await Promise.all(whole.map((url) => thumbnail(url)))
  const small = { ...entry, thumbs }
  set((s) => {
    const { [messageId]: _oldId, ...restSent } = s.sent
    const { [text]: _oldText, ...restByText } = s.sentByText
    return pruneSentCache({ ...restSent, [messageId]: small }, { ...restByText, [text]: small }, SENT_KEPT)
  })
  saveSent()
}

export function sentOf(item: Extract<Item, { kind: 'user' }>): Sent | undefined {
  const { sent, sentByText } = get()
  return (item.messageId && sent[item.messageId]) || sentByText[item.text.trim()]
}

// ---------------------------------------------------------------------------
// Sending

/** Sends to a conversation now, carrying what it carries. */
export async function deliver(
  agentId: string,
  text: string,
  images: ImageInput[],
  attachments: Json[],
  behavior?: 'steer' | 'interrupt',
): Promise<boolean> {
  const messageId = crypto.randomUUID()
  const said = textToSend(text, images)
  // Shown at once; the small copies kept for later follow.
  void keepSent(
    messageId,
    said,
    images,
    attachments.map((a) => String(a.fileName ?? 'file')),
  )
  return sendMessage(agentId, said, {
    messageId,
    images: imagesJson(images),
    attachments,
    activeTurnBehavior: behavior,
  })
}

/**
 * What a new agent's first message carries, from composer `key`: its
 * text, pictures and files (a fork's context among them). `null` while a
 * file is still on its way, or with nothing to send.
 */
export async function firstMessage(
  key: string,
  text: string,
): Promise<{ prompt: string; images: Json[]; attachments: Json[]; messageId: string } | null> {
  const list = attachmentsOf(key)
  if (!text.trim() && list.length === 0) return null
  if (uploading(key)) {
    notify(t('Wait for the files to finish uploading'))
    return null
  }
  const { images, attachments } = payloadOf(list)
  const messageId = crypto.randomUUID()
  // A fork's context alone says what to do with it.
  const prompt =
    textToSend(text, images) ||
    (attachments.length ? 'Read the attached file first, then wait for what I ask next.' : '')
  void keepSent(
    messageId,
    prompt,
    images,
    list.flatMap((a) => (a.kind === 'file' && a.status === 'ready' ? [a.name] : [])),
  )
  return { prompt, images: imagesJson(images), attachments, messageId }
}

/** What Aries itself does for a message that is one of these commands, in place of sending it. */
function native(agent: Agent, text: string): boolean {
  const name = /^\/([A-Za-z-]+)$/.exec(text.trim())?.[1]?.toLowerCase()
  if ((name === 'clear' || name === 'new' || name === 'reset') && agent.workspaceId) {
    draftAgent(agent.workspaceId)
    return true
  }
  return false
}

/**
 * The composer's message to a live agent, the way the setting (or the
 * choice for this one message) says while it works: into the turn,
 * stopping it first, or queued for its end. Returns whether it went (the
 * composer is cleared then).
 */
export function sendFromComposer(agent: Agent, text: string): boolean {
  const key = agent.id
  const list = attachmentsOf(key)
  const noted = notesOf(agent.id).some((n) => !n.draft)
  const quoted = quotesOf(agent.id).some((q) => q.text.trim())
  if (!text.trim() && list.length === 0 && !noted && !quoted) return false
  if (uploading(key)) {
    notify(t('Wait for the files to finish uploading'))
    return false
  }
  if (list.length === 0 && !quoted && native(agent, text)) return true
  // Quoted excerpts and reply notes serialize into plain Markdown ahead of the user's message.
  const quotes = takeQuotes(agent.id)
  if (quotes.length) text = withQuotes(quotes, text)
  const notes = takeNotes(agent.id)
  if (notes.length) text = withNotes(notes, text)
  const { images, attachments } = payloadOf(list)
  const behavior = get().sendNextAs ?? useSettings.getState().sendBehavior
  set((s) => ({ sendNextAs: null, held: { ...s.held, [key]: false } }))
  clearAttachments(key)
  const running = isRunning(agent)
  // One waiting on a permission would never end its turn: it is not queued.
  if (running && behavior === 'queue' && agent.pending.length === 0) {
    set((s) => ({
      queues: {
        ...s.queues,
        [key]: enqueue(s.queues[key], { id: crypto.randomUUID(), text: text.trim(), images, attachments }),
      },
    }))
    return true
  }
  void deliver(
    agent.id,
    text,
    images,
    attachments,
    running ? (behavior === 'steer' ? 'steer' : 'interrupt') : undefined,
  )
  return true
}

export function setSendNextAs(behavior: SendBehavior | null): void {
  set({ sendNextAs: behavior })
}

export function removeFromQueue(agentId: string, id: string): void {
  set((s) => ({ queues: { ...s.queues, [agentId]: removeQueued(s.queues[agentId], id) } }))
}

/** A queued message back in the composer, to be changed and sent again. */
export function editQueued(agentId: string, id: string): Queued | undefined {
  const item = get().queues[agentId]?.find((q) => q.id === id)
  if (!item) return undefined
  removeFromQueue(agentId, id)
  putAttachments(
    agentId,
    item.images.map((i) => ({
      id: crypto.randomUUID(),
      kind: 'image' as const,
      name: i.name,
      mime: i.mime,
      data: i.data,
      url: `data:${i.mime};base64,${i.data}`,
    })),
  )
  putAttachments(
    agentId,
    item.attachments.map((f) => ({
      id: crypto.randomUUID(),
      kind: 'file' as const,
      name: String(f.fileName ?? 'file'),
      mime: String(f.mimeType ?? ''),
      size: Number(f.size ?? 0),
      status: 'ready' as const,
      file: f,
    })),
  )
  return item
}

/** A queued message sent into the turn now. */
export function steerNow(agentId: string, id: string): void {
  const item = get().queues[agentId]?.find((q) => q.id === id)
  if (!item) return
  removeFromQueue(agentId, id)
  const agent = useApp.getState().agents[agentId]
  void deliver(agentId, item.text, item.images, item.attachments, agent && isRunning(agent) ? 'steer' : undefined)
}

export function holdQueue(agentId: string, held: boolean): void {
  set((s) => ({ held: { ...s.held, [agentId]: held } }))
}

const flushing = new Set<string>()

/** Sends each agent's next queued message once its turn has ended: from the main window alone, whichever it was queued in. */
function flushQueues(): void {
  if (!isMainWindow) return
  const { queues, held } = get()
  const agents = useApp.getState().agents
  for (const [agentId, list] of Object.entries(queues)) {
    const agent = agents[agentId]
    if (!list.length || !agent || held[agentId] || flushing.has(agentId)) continue
    if (isRunning(agent) || agent.pending.length > 0) continue
    const [next, rest] = takeNext(list)
    if (!next) continue
    // Marked before the queue changes: the change runs this again at once,
    // which would send the next one too.
    flushing.add(agentId)
    set((s) => ({ queues: { ...s.queues, [agentId]: rest } }))
    void deliver(agentId, next.text, next.images, next.attachments).finally(() => flushing.delete(agentId))
  }
}

useApp.subscribe((s, prev) => {
  if (s.agents !== prev.agents) flushQueues()
})
useConversation.subscribe((s, prev) => {
  if (s.queues !== prev.queues || s.held !== prev.held) flushQueues()
})

// ---------------------------------------------------------------------------
// Slash commands and mentions

export function commandsKey(agentId?: string, provider?: string, cwd?: string): string {
  return agentId ?? `${provider ?? ''}|${cwd ?? ''}`
}

/** The command lists being asked for, by key: one question at a time. */
const askingCommands = new Set<string>()

/**
 * Asks the service for the commands each time the list opens: it answers
 * from what it keeps unless that is old or was not whole (Codex's skills
 * not listed), so a skill put in since shows. The list known stays shown
 * while it is asked, and when the asking fails.
 */
export function loadCommands(agentId?: string, provider?: string, cwd?: string): void {
  const key = commandsKey(agentId, provider, cwd)
  if (askingCommands.has(key)) return
  if (!agentId && (!provider || !cwd)) return
  askingCommands.add(key)
  if (!Array.isArray(get().commands[key])) set((s) => ({ commands: { ...s.commands, [key]: 'loading' } }))
  const body: Json = agentId ? { agentId } : { agentId: key, provider, cwd }
  client
    .request('list_commands_request', body, 60_000)
    .then((p) => set((s) => ({ commands: { ...s.commands, [key]: commandsOf(p) } })))
    .catch(() =>
      set((s) => {
        const known = s.commands[key]
        return { commands: { ...s.commands, [key]: Array.isArray(known) ? known : [] } }
      }),
    )
    .finally(() => askingCommands.delete(key))
}

let asked = 0

/** Files and folders under `cwd` that match `query`, for an `@` mention. */
export function suggestFiles(cwd: string, query: string): void {
  const seq = ++asked
  client
    .request('directory_suggestions_request', {
      query,
      cwd,
      includeFiles: true,
      includeDirectories: true,
      limit: 12,
    })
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
    await client.request('agent.rewind.request', { agentId, messageId, mode }, 120_000)
    // Gone from the screen now: the record fetched again after it no longer has the message, and the last
    // message on the screen not in the record would be kept as one sent from here that is still on its way.
    if (mode !== 'files') cutTimeline(agentId, messageId)
    notify(mode === 'files' ? t('Files rewound') : t('Rewound'))
    return true
  } catch (error) {
    failed(t('Rewind failed'))(error)
    return false
  }
}

/**
 * A message written again, as "edit from here": the conversation goes
 * back to before it (the files stay as they are) and its words, pictures
 * and all, stand in the composer to be changed and sent.
 */
export async function editFrom(
  agent: Agent,
  item: Extract<Item, { kind: 'user' }>,
  putBack: (message: { text: string; images: ImageInput[]; attachments: Json[] }) => void,
): Promise<void> {
  if (!item.messageId) return
  if (isRunning(agent)) {
    notify(t('The agent is working: stop it first'))
    return
  }
  if (!(await rewind(agent.id, item.messageId, 'conversation'))) return
  const sent = sentOf(item)
  const names = sent?.imageNames ?? []
  // Whole, not the bubble's small copies: after a restart, from disk.
  const whole = sent?.images.length
    ? sent.images
    : sent?.thumbs.length
      ? ((await window.aries?.pictures?.find(agent.cwd, item.messageId, item.text).catch(() => [])) ?? [])
      : []
  // Its words with its pictures where their `[name]` stood, as it was sent (the text set first and
  // the pictures after raced: the pictures' chips took the place of the words).
  const images = (whole.length ? whole : (sent?.thumbs ?? [])).map((url, i) => {
    const mime = /^data:([^;]+);/.exec(url)?.[1] ?? 'image/png'
    return { name: names[i] ?? 'image.png', mime, data: url.slice(url.indexOf(',') + 1) }
  })
  putBack({ text: item.text, images, attachments: [] })
}

/** The conversation, as a file a new agent in the same workspace is given to read. */
export async function fork(agent: Agent): Promise<void> {
  if (!agent.workspaceId) return
  try {
    const payload = await client.request('agent.fork_context.request', { agentId: agent.id })
    const file = payload.attachment
    if (!file || typeof file !== 'object') {
      notify(t('Nothing to fork yet'))
      return
    }
    const key = `new:${agent.workspaceId}`
    patchAttachments(key, (list) => [
      ...list.filter((a) => !(a.kind === 'file' && a.context)),
      {
        id: crypto.randomUUID(),
        kind: 'file',
        name: agent.title,
        mime: 'text/markdown',
        size: Number((file as Json).size ?? 0),
        status: 'ready',
        file: file as Json,
        context: true,
      },
    ])
    draftAgent(agent.workspaceId)
  } catch (error) {
    failed(t('Fork failed'))(error)
  }
}

// ---------------------------------------------------------------------------
// Sub-agents and background work

export function loadAgentWork(agentId: string): void {
  client
    .request('agent.provider_subagents.list.request', { parentAgentId: agentId })
    .then((p) => {
      const list = uniqueBy(
        Array.isArray(p.subagents) ? p.subagents.map(subagentOf).filter((s): s is Subagent => !!s) : [],
        (s) => s.id,
      )
      set((s) => ({ subagents: { ...s.subagents, [agentId]: list } }))
    })
    .catch(() => {})
  client
    .request('agent.background_work.list.request', { agentId })
    .then((p) => set((s) => ({ background: { ...s.background, [agentId]: backgroundOf(p) } })))
    .catch(() => {})
}

onServiceEvent('agent.provider_subagents.update', (payload) => {
  if (payload.kind !== 'upsert') return
  const sub = subagentOf(payload.subagent)
  if (!sub?.parentId) return
  set((s) => ({ subagents: { ...s.subagents, [sub.parentId]: upsertSubagent(s.subagents[sub.parentId], sub) } }))
  // Its conversation open: what it said last, now that it moved on.
  if (get().openSub?.id === sub.id) void loadSubTimeline(sub.parentId, sub.id, true)
})

onServiceEvent('agent.background_work.update', (payload) => {
  const agentId = typeof payload.agentId === 'string' ? payload.agentId : ''
  if (agentId) set((s) => ({ background: { ...s.background, [agentId]: backgroundOf(payload) } }))
})

export function stopBackground(agentId: string, itemId: string, stopToken: string): void {
  client
    .request('agent.background_work.stop.request', { agentId, itemId, stopToken })
    .then(() => notify(t('Asked to stop')))
    .catch(failed(t('Could not stop it')))
}

export function openSubagent(parentId: string, id: string): void {
  set({ openSub: { parentId, id } })
  void loadSubTimeline(parentId, id)
}

export function closeSubagent(): void {
  set({ openSub: null })
}

export async function loadSubTimeline(parentId: string, id: string, quiet = false): Promise<void> {
  if (!quiet)
    set((s) => {
      const { [id]: existing, ...rest } = s.subTimelines
      return {
        subTimelines: capRecord(
          { ...rest, [id]: { items: existing?.items ?? [], loading: true } },
          MAX_SUB_TIMELINES,
          s.openSub?.id,
        ),
      }
    })
  try {
    const p = await client.request('agent.provider_subagents.timeline.get.request', {
      parentAgentId: parentId,
      subagentId: id,
      direction: 'tail',
      limit: 300,
    })
    const rows = (Array.isArray(p.rows) ? p.rows : Array.isArray(p.entries) ? p.entries : []) as Json[]
    // Deltas the record keeps as separate rows join up as the live view does.
    const items = mergeSubTimelineItems(settled(rows.map((e) => itemOf(e.item ?? e)).filter((i): i is Item => !!i)))
    set((s) => {
      const { [id]: _old, ...rest } = s.subTimelines
      return {
        subTimelines: capRecord({ ...rest, [id]: { items, loading: false } }, MAX_SUB_TIMELINES, s.openSub?.id),
      }
    })
  } catch (error) {
    set((s) => {
      const { [id]: existing, ...rest } = s.subTimelines
      return {
        subTimelines: capRecord(
          {
            ...rest,
            [id]: { items: existing?.items ?? [], loading: false, error: (error as Error).message },
          },
          MAX_SUB_TIMELINES,
          s.openSub?.id,
        ),
      }
    })
  }
}

// ---------------------------------------------------------------------------
// Claude Code sessions open somewhere else

let looking: ReturnType<typeof setInterval> | null = null

/** Looks every few seconds which Claude Code sessions run in the background here, while one of ours might. */
export function watchElsewhere(): () => void {
  const look = () => {
    const ours = Object.values(useApp.getState().agents).some((a) => a.provider.startsWith('claude') && a.sessionId)
    if (!ours || !window.aries.claudeBackgroundSessions) return
    window.aries
      .claudeBackgroundSessions()
      .then((list) => {
        const now = get().elsewhere
        if (list.length !== now.length || list.some((s, i) => s !== now[i])) set({ elsewhere: list })
      })
      .catch(() => {})
  }
  look()
  looking ??= setInterval(look, 5000)
  return () => {
    if (looking) clearInterval(looking)
    looking = null
  }
}

export async function closeElsewhere(session: string): Promise<void> {
  const result = await window.aries.claudeStop(session)
  if (result.ok) {
    set((s) => ({ elsewhere: s.elsewhere.filter((x) => x !== session) }))
    notify(t('Closed there: the conversation goes on here'))
  } else {
    notify(tf('Could not close it there: {}', result.error), 'error')
  }
}
