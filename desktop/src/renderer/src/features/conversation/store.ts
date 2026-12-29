import { create } from 'zustand'
import { t, tf } from '@/i18n'
import { type Agent, isBusyOrWaiting, isRunning } from '@aries/core/model'
import { type Item, settled, itemOf } from '@aries/core/timeline'
import { type SendBehavior, useSettings } from '@/store/settings'
import { clearEmptyPictures, notesOf, quotesOf, takeNotes, takeQuotes } from '../timeline/store'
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
import { onAnotherComputer, useHosts } from '../hosts/store'
import {
  backgroundOf,
  type BackgroundItem,
  commandsOf,
  enqueue,
  fileFrames,
  type ImageInput,
  isImageMime,
  messagePictures,
  type Queued,
  removeQueued,
  removeSubagents,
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
      file?: Json
      context?: boolean
    }

export interface Sent {
  thumbs: string[]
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
  attachments: Record<string, Attachment[]>
  queues: Record<string, Queued[]>
  held: Record<string, boolean>
  sendNextAs: SendBehavior | null
  commands: Record<string, SlashCommand[] | 'loading'>
  suggestions: { cwd: string; query: string; entries: Suggestion[] } | null
  subagents: Record<string, Subagent[]>
  subTimelines: Record<string, SubTimeline>
  openSub: { parentId: string; id: string } | null
  background: Record<string, BackgroundItem[]>
  sent: Record<string, Sent>
  sentByText: Record<string, Sent>
  elsewhere: string[]
}

const SENT_KEY = 'aries.sentPictures'
const SENT_KEPT = 80
const SENT_FULL_KEPT = 6
const MAX_SUB_TIMELINES = 20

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
share('sent', useConversation, { keys: ['sent', 'sentByText'], late: true })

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

const IMAGE_INLINE_MAX = 5 * 1024 * 1024

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'))
    reader.readAsDataURL(file)
  })
}

const namesIn = (key: string): string[] => (useConversation.getState().attachments[key] ?? []).map((a) => a.name)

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
onServiceEvent('rpc_error', (payload) => {
  const id = typeof payload.requestId === 'string' ? payload.requestId : ''
  const done = uploads.get(id)
  if (!done) return
  uploads.delete(id)
  done({ error: String(payload.error ?? 'Upload failed') })
})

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
    if (!attachmentsOf(key).some((a) => a.id === id)) return
    mark({ status: 'failed' })
    notify(tf('Could not upload “{}”: {}', name, (error as Error).message), 'error')
  }
}

if (typeof window !== 'undefined' && isMainWindow)
  window.aries?.onWindowClosed?.(() => {
    const lost = (a: Attachment) => a.kind === 'file' && a.status === 'uploading' && !uploads.has(a.id)
    for (const [key, list] of Object.entries(get().attachments))
      if (!isNewComposer(key) && list.some(lost))
        patchAttachments(key, (now) => now.map((a) => (a.kind === 'file' && lost(a) ? { ...a, status: 'failed' } : a)))
  })

export const uploading = (key: string): boolean =>
  attachmentsOf(key).some((a) => a.kind === 'file' && a.status === 'uploading')

export function payloadOf(list: Attachment[]): { images: ImageInput[]; attachments: Json[] } {
  return {
    images: list.flatMap((a) => (a.kind === 'image' ? [{ name: a.name, mime: a.mime, data: a.data }] : [])),
    attachments: list.flatMap((a) => (a.kind === 'file' && a.status === 'ready' && a.file ? [a.file] : [])),
  }
}

export const imagesJson = (images: ImageInput[]): Json[] =>
  images.map((i) => ({ data: i.data, mimeType: i.mime, name: i.name.replace(/[[\]\n]/g, ' ').trim() }))

function thumbnail(url: string, max = 360): Promise<string> {
  if (typeof Image === 'undefined' || typeof document === 'undefined') return Promise.resolve(url)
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

const sentOwner = new Map<string, string>()
const sentPersisted = new Set<string>()
const fullImageLru = new Set<string>()

function replaceSentEntry(
  s: ConversationState,
  messageId: string,
  prevEntry: Sent,
  nextEntry: Sent,
): Pick<ConversationState, 'sent' | 'sentByText'> {
  const sent = { ...s.sent, [messageId]: nextEntry }
  let sentByText = s.sentByText
  let textChanged = false
  for (const [k, v] of Object.entries(s.sentByText)) {
    if (v === prevEntry) {
      if (!textChanged) {
        sentByText = { ...s.sentByText }
        textChanged = true
      }
      sentByText[k] = nextEntry
    }
  }
  return { sent, sentByText }
}

function evictFullImages(): void {
  const curSent = get().sent
  for (const id of [...fullImageLru]) {
    if (!(id in curSent) || curSent[id].images.length === 0) {
      fullImageLru.delete(id)
    }
  }
  const ids = [...fullImageLru]
  const cutoff = ids.length - SENT_FULL_KEPT
  if (cutoff <= 0) return
  const evictIds: string[] = []
  for (let i = 0; i < cutoff; i++) {
    const id = ids[i]
    if (sentPersisted.has(id)) evictIds.push(id)
  }
  if (evictIds.length === 0) return
  set((s) => {
    let sent = s.sent
    let sentByText = s.sentByText
    let changed = false
    let textCopied = false
    const evictedRefs = new Map<Sent, Sent>()
    for (const id of evictIds) {
      fullImageLru.delete(id)
      const prev = sent[id]
      if (!prev || prev.images.length === 0) continue
      if (!changed) {
        sent = { ...sent }
        changed = true
      }
      const next: Sent = { ...prev, images: [] }
      sent[id] = next
      evictedRefs.set(prev, next)
    }
    if (!changed) return s
    for (const [k, v] of Object.entries(sentByText)) {
      const next = evictedRefs.get(v)
      if (next) {
        if (!textCopied) {
          sentByText = { ...sentByText }
          textCopied = true
        }
        sentByText[k] = next
      }
    }
    return { sent, sentByText }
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
  } catch {}
}

export async function keepSent(
  messageId: string,
  text: string,
  images: ImageInput[],
  files: string[],
  agentId?: string,
): Promise<void> {
  if (!images.length && !files.length) return
  if (agentId) sentOwner.set(messageId, agentId)
  const whole = images.map((i) => `data:${i.mime};base64,${i.data}`)
  const imageNames = images.map((i) => i.name)
  const immediate: Sent = { thumbs: whole, images: whole, imageNames, files }
  sentPersisted.delete(messageId)
  if (whole.length) {
    fullImageLru.delete(messageId)
    fullImageLru.add(messageId)
  } else {
    fullImageLru.delete(messageId)
  }
  set((s) => {
    const { [messageId]: _oldId, ...restSent } = s.sent
    const nextSent = { ...restSent, [messageId]: immediate }
    let nextByText = s.sentByText
    if (text) {
      const { [text]: _oldText, ...restByText } = s.sentByText
      nextByText = { ...restByText, [text]: immediate }
    }
    const pruned = pruneSentCache(nextSent, nextByText, SENT_KEPT)
    if (pruned.sent !== nextSent) {
      for (const id of Object.keys(nextSent)) {
        if (!(id in pruned.sent)) {
          sentOwner.delete(id)
          sentPersisted.delete(id)
          fullImageLru.delete(id)
        }
      }
    }
    return pruned
  })
  if (!whole.length) {
    saveSent()
    return
  }
  evictFullImages()
  const thumbs = await Promise.all(whole.map((url) => thumbnail(url)))
  if (agentId && !sentOwner.has(messageId)) return
  set((s) => {
    const cur = s.sent[messageId]
    if (!cur) return s
    return replaceSentEntry(s, messageId, cur, { ...cur, thumbs })
  })
  saveSent()
}

export function markSentPersisted(messageId: string, text: string): void {
  if (!(messageId in get().sent)) return
  const owner = sentOwner.get(messageId)
  if (owner && !(owner in useApp.getState().agents)) return
  clearEmptyPictures(messageId, text)
  sentPersisted.add(messageId)
  evictFullImages()
}

export function sentOf(item: Extract<Item, { kind: 'user' }>): Sent | undefined {
  const { sent, sentByText } = get()
  return (item.messageId && sent[item.messageId]) || sentByText[item.text.trim()]
}

export async function deliver(
  agentId: string,
  text: string,
  images: ImageInput[],
  attachments: Json[],
  behavior?: 'steer' | 'interrupt',
): Promise<boolean> {
  const messageId = crypto.randomUUID()
  const said = textToSend(text, images)
  void keepSent(
    messageId,
    said,
    images,
    attachments.map((a) => String(a.fileName ?? 'file')),
    agentId,
  )
  const ok = await sendMessage(agentId, said, {
    messageId,
    images: imagesJson(images),
    attachments,
    activeTurnBehavior: behavior,
  })
  if (ok) markSentPersisted(messageId, said)
  return ok
}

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

function native(agent: Agent, text: string): boolean {
  const name = /^\/([A-Za-z-]+)$/.exec(text.trim())?.[1]?.toLowerCase()
  if ((name === 'clear' || name === 'new' || name === 'reset') && agent.workspaceId) {
    draftAgent(agent.workspaceId)
    return true
  }
  return false
}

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
  const quotes = takeQuotes(agent.id)
  if (quotes.length) text = withQuotes(quotes, text)
  const notes = takeNotes(agent.id)
  if (notes.length) text = withNotes(notes, text)
  const { images, attachments } = payloadOf(list)
  const behavior = get().sendNextAs ?? useSettings.getState().sendBehavior
  set((s) => ({ sendNextAs: null, held: { ...s.held, [key]: false } }))
  clearAttachments(key)
  const running = isRunning(agent)
  const busy = isBusyOrWaiting(agent)
  if (busy && behavior === 'queue' && agent.pending.length === 0) {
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

export function holdQueue(agentId: string, held: boolean): void {
  set((s) => ({ held: { ...s.held, [agentId]: held } }))
}

const flushing = new Set<string>()

function flushQueues(): void {
  if (!isMainWindow) return
  const { queues, held } = get()
  const agents = useApp.getState().agents
  for (const [agentId, list] of Object.entries(queues)) {
    const agent = agents[agentId]
    if (!list.length || !agent || held[agentId] || flushing.has(agentId)) continue
    if (isBusyOrWaiting(agent) || agent.pending.length > 0) continue
    const [next, rest] = takeNext(list)
    if (!next) continue
    flushing.add(agentId)
    set((s) => ({ queues: { ...s.queues, [agentId]: rest } }))
    void deliver(agentId, next.text, next.images, next.attachments).finally(() => flushing.delete(agentId))
  }
}

function pruneRemovedAgents(agents: Record<string, Agent>, prevAgents: Record<string, Agent>): void {
  const removed = new Set<string>()
  for (const id of Object.keys(prevAgents)) {
    if (!(id in agents)) removed.add(id)
  }
  if (removed.size === 0) return
  const state = get()
  const dropRecord = <T>(record: Record<string, T>): [Record<string, T>, boolean] => {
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
  const [subagents, subChanged] = dropRecord(state.subagents)
  const [background, bgChanged] = dropRecord(state.background)
  const [commands, cmdChanged] = dropRecord(state.commands)
  const [queues, qChanged] = dropRecord(state.queues)
  const [held, heldChanged] = dropRecord(state.held)
  const [attachments, attChanged] = dropRecord(state.attachments)
  let subTimelines = state.subTimelines
  let subTlChanged = false
  const removedSubs = new Set<string>()
  for (const id of removed) {
    subagentLoadGen.delete(id)
    subagentPendingUpserts.delete(id)
    backgroundLoadGen.delete(id)
    for (const sub of state.subagents[id] ?? []) {
      removedSubs.add(sub.id)
      removedSubs.add(subTimelineKey(id, sub.id))
    }
  }
  for (const key of Array.from(subTimelineLoadGen.keys())) {
    const sep = key.indexOf(':')
    const prefix = sep > 0 ? key.slice(0, sep) : ''
    if (removedSubs.has(key) || (prefix && removed.has(prefix))) {
      subTimelineLoadGen.delete(key)
      subTimelineInFlight.delete(key)
    }
  }
  for (const key of Object.keys(subTimelines)) {
    const sep = key.indexOf(':')
    const prefix = sep > 0 ? key.slice(0, sep) : ''
    if (removedSubs.has(key) || (prefix && removed.has(prefix))) {
      if (!subTlChanged) {
        subTimelines = { ...subTimelines }
        subTlChanged = true
      }
      delete subTimelines[key]
    }
  }
  const dropOpenSub = !!state.openSub && removed.has(state.openSub.parentId)
  let sent = state.sent
  let sentByText = state.sentByText
  let sentChanged = false
  const removedSentIds: string[] = []
  for (const [msgId, owner] of sentOwner) {
    if (removed.has(owner)) removedSentIds.push(msgId)
  }
  if (removedSentIds.length > 0) {
    const goneEntries = new Set<Sent>()
    for (const msgId of removedSentIds) {
      sentOwner.delete(msgId)
      sentPersisted.delete(msgId)
      fullImageLru.delete(msgId)
      if (msgId in sent) {
        if (!sentChanged) {
          sent = { ...sent }
          sentChanged = true
        }
        goneEntries.add(sent[msgId])
        delete sent[msgId]
      }
    }
    if (sentChanged && goneEntries.size > 0) {
      const nextByText: Record<string, Sent> = {}
      for (const [k, v] of Object.entries(sentByText)) {
        if (!goneEntries.has(v)) nextByText[k] = v
      }
      sentByText = nextByText
    }
  }
  if (
    !subChanged &&
    !bgChanged &&
    !cmdChanged &&
    !qChanged &&
    !heldChanged &&
    !attChanged &&
    !subTlChanged &&
    !dropOpenSub &&
    !sentChanged
  ) {
    return
  }
  set({
    ...(subChanged ? { subagents } : {}),
    ...(bgChanged ? { background } : {}),
    ...(cmdChanged ? { commands } : {}),
    ...(qChanged ? { queues } : {}),
    ...(heldChanged ? { held } : {}),
    ...(attChanged ? { attachments } : {}),
    ...(subTlChanged ? { subTimelines } : {}),
    ...(dropOpenSub ? { openSub: null } : {}),
    ...(sentChanged ? { sent, sentByText } : {}),
  })
  if (sentChanged) saveSent()
}

useApp.subscribe((s, prev) => {
  if (s.agents !== prev.agents) {
    pruneRemovedAgents(s.agents, prev.agents)
    flushQueues()
  }
})
useConversation.subscribe((s, prev) => {
  if (s.queues !== prev.queues || s.held !== prev.held) flushQueues()
})

export function commandsKey(agentId?: string, provider?: string, cwd?: string): string {
  return agentId ?? `${provider ?? ''}|${cwd ?? ''}`
}

const askingCommands = new Set<string>()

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

export async function rewind(agentId: string, messageId: string, mode: RewindMode): Promise<boolean> {
  try {
    await client.request('agent.rewind.request', { agentId, messageId, mode }, 120_000)
    if (mode !== 'files') cutTimeline(agentId, messageId)
    notify(mode === 'files' ? t('Files rewound') : t('Rewound'))
    return true
  } catch (error) {
    failed(t('Rewind failed'))(error)
    return false
  }
}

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
  const whole = sent?.images.length
    ? sent.images
    : sent?.thumbs.length
      ? await messagePictures(client, agent.id, item.messageId, item.text)
      : []
  const images = (whole.length ? whole : (sent?.thumbs ?? [])).map((url, i) => {
    const mime = /^data:([^;]+);/.exec(url)?.[1] ?? 'image/png'
    return { name: names[i] ?? 'image.png', mime, data: url.slice(url.indexOf(',') + 1) }
  })
  putBack({ text: item.text, images, attachments: [] })
}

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

export const subTimelineKey = (parentId: string, id: string): string => `${parentId}:${id}`

const subagentLoadGen = new Map<string, number>()
const subagentPendingUpserts = new Map<string, Map<string, Subagent>>()
const subagentPendingRemovals = new Map<string, Set<string>>()
const backgroundLoadGen = new Map<string, number>()
const subTimelineLoadGen = new Map<string, number>()
const subTimelineInFlight = new Set<string>()

export function loadAgentWork(agentId: string): void {
  const gen = (subagentLoadGen.get(agentId) ?? 0) + 1
  subagentLoadGen.set(agentId, gen)
  const pending = new Map<string, Subagent>()
  const pendingRemovals = new Set<string>()
  subagentPendingUpserts.set(agentId, pending)
  subagentPendingRemovals.set(agentId, pendingRemovals)
  client
    .request('agent.provider_subagents.list.request', { parentAgentId: agentId })
    .then((p) => {
      if (subagentLoadGen.get(agentId) !== gen) return
      subagentPendingUpserts.delete(agentId)
      subagentPendingRemovals.delete(agentId)
      let list = uniqueBy(
        Array.isArray(p.subagents) ? p.subagents.map(subagentOf).filter((s): s is Subagent => !!s) : [],
        (s) => s.id,
      )
      if (pendingRemovals.size > 0) list = removeSubagents(list, [...pendingRemovals])
      for (const liveSub of pending.values()) {
        list = upsertSubagent(list, liveSub)
      }
      set((s) => ({ subagents: { ...s.subagents, [agentId]: list } }))
    })
    .catch(() => {
      if (subagentLoadGen.get(agentId) === gen) {
        subagentPendingUpserts.delete(agentId)
        subagentPendingRemovals.delete(agentId)
      }
    })
  const bgGen = (backgroundLoadGen.get(agentId) ?? 0) + 1
  backgroundLoadGen.set(agentId, bgGen)
  client
    .request('agent.background_work.list.request', { agentId })
    .then((p) => {
      if (backgroundLoadGen.get(agentId) !== bgGen) return
      set((s) => ({ background: { ...s.background, [agentId]: backgroundOf(p) } }))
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
  }
  set((s) => {
    const nextSubs = removeSubagents(s.subagents[parentId], ids)
    const nextTimelines = { ...s.subTimelines }
    for (const id of gone) delete nextTimelines[subTimelineKey(parentId, id)]
    const openSub = s.openSub && s.openSub.parentId === parentId && gone.has(s.openSub.id) ? null : s.openSub
    return {
      subagents: { ...s.subagents, [parentId]: nextSubs },
      subTimelines: nextTimelines,
      openSub,
    }
  })
}

onServiceEvent('agent.provider_subagents.update', (payload) => {
  if (payload.kind === 'remove') {
    const parentId = typeof payload.parentAgentId === 'string' ? payload.parentAgentId : ''
    const ids = Array.isArray(payload.subagentIds)
      ? payload.subagentIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : []
    applySubagentRemovals(parentId, ids)
    return
  }
  if (payload.kind !== 'upsert') return
  const sub = subagentOf(payload.subagent)
  if (!sub?.parentId) return
  subagentPendingRemovals.get(sub.parentId)?.delete(sub.id)
  subagentPendingUpserts.get(sub.parentId)?.set(sub.id, sub)
  set((s) => ({ subagents: { ...s.subagents, [sub.parentId]: upsertSubagent(s.subagents[sub.parentId], sub) } }))
  const open = get().openSub
  if (open?.parentId === sub.parentId && open.id === sub.id) void loadSubTimeline(sub.parentId, sub.id, true)
})

export async function deleteSubagent(parentId: string, subagentId: string, force = false): Promise<boolean> {
  try {
    const res = await client.request('agent.provider_subagents.delete.request', {
      parentAgentId: parentId,
      subagentId,
      force,
    })
    const deleted = Array.isArray(res.deletedIds)
      ? res.deletedIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [subagentId]
    applySubagentRemovals(parentId, deleted)
    notify(t('Sub-agent removed'))
    return true
  } catch (error) {
    failed(t('Could not remove sub-agent'))(error)
    return false
  }
}

export async function cleanupSettledSubagents(parentId: string): Promise<number> {
  try {
    const res = await client.request('agent.provider_subagents.delete.request', {
      parentAgentId: parentId,
      all: true,
    })
    const deleted = Array.isArray(res.deletedIds)
      ? res.deletedIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : []
    if (deleted.length > 0) {
      applySubagentRemovals(parentId, deleted)
      notify(tf(deleted.length === 1 ? 'Removed {} sub-agent' : 'Removed {} sub-agents', deleted.length))
    }
    return deleted.length
  } catch (error) {
    failed(t('Could not remove sub-agent'))(error)
    return 0
  }
}

onServiceEvent('agent.background_work.update', (payload) => {
  const agentId = typeof payload.agentId === 'string' ? payload.agentId : ''
  if (!agentId) return
  backgroundLoadGen.set(agentId, (backgroundLoadGen.get(agentId) ?? 0) + 1)
  set((s) => ({ background: { ...s.background, [agentId]: backgroundOf(payload) } }))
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
  const key = subTimelineKey(parentId, id)
  if (quiet && subTimelineInFlight.has(key)) return
  const gen = (subTimelineLoadGen.get(key) ?? 0) + 1
  subTimelineLoadGen.set(key, gen)
  subTimelineInFlight.add(key)
  const keepKeyOf = (open: { parentId: string; id: string } | null) =>
    open ? subTimelineKey(open.parentId, open.id) : undefined
  if (!quiet)
    set((s) => {
      const { [key]: existing, ...rest } = s.subTimelines
      return {
        subTimelines: capRecord(
          { ...rest, [key]: { items: existing?.items ?? [], loading: true } },
          MAX_SUB_TIMELINES,
          keepKeyOf(s.openSub),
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
    if (subTimelineLoadGen.get(key) !== gen) return
    const rows = (Array.isArray(p.rows) ? p.rows : Array.isArray(p.entries) ? p.entries : []) as Json[]
    const items = mergeSubTimelineItems(settled(rows.map((e) => itemOf(e.item ?? e)).filter((i): i is Item => !!i)))
    set((s) => {
      const { [key]: _old, ...rest } = s.subTimelines
      return {
        subTimelines: capRecord({ ...rest, [key]: { items, loading: false } }, MAX_SUB_TIMELINES, keepKeyOf(s.openSub)),
      }
    })
  } catch (error) {
    if (subTimelineLoadGen.get(key) !== gen) return
    set((s) => {
      const { [key]: existing, ...rest } = s.subTimelines
      return {
        subTimelines: capRecord(
          {
            ...rest,
            [key]: { items: existing?.items ?? [], loading: false, error: (error as Error).message },
          },
          MAX_SUB_TIMELINES,
          keepKeyOf(s.openSub),
        ),
      }
    })
  } finally {
    if (subTimelineLoadGen.get(key) === gen) subTimelineInFlight.delete(key)
  }
}

let looking: ReturnType<typeof setInterval> | null = null

export function watchElsewhere(): () => void {
  let seq = 0
  const clear = () => {
    seq += 1
    if (get().elsewhere.length) set({ elsewhere: [] })
  }
  const look = () => {
    if (typeof document !== 'undefined' && document.hidden) return
    const { conn, agents } = useApp.getState()
    if (conn.status !== 'open' || onAnotherComputer(useHosts.getState().state)) {
      clear()
      return
    }
    const ours = Object.values(agents).some((a) => a.provider.startsWith('claude') && a.sessionId)
    if (!ours) {
      clear()
      return
    }
    const asked = ++seq
    client
      .request('provider.claude.background.list.request', {})
      .then((res) => {
        if (seq !== asked) return
        const list = Array.isArray(res.sessions) ? res.sessions.filter((s): s is string => typeof s === 'string') : []
        const now = get().elsewhere
        if (list.length !== now.length || list.some((s, i) => s !== now[i])) set({ elsewhere: list })
      })
      .catch(() => {
        if (seq === asked && get().elsewhere.length) set({ elsewhere: [] })
      })
  }
  const start = () => {
    if (looking || (typeof document !== 'undefined' && document.hidden)) return
    looking = setInterval(look, 5000)
  }
  const stop = () => {
    if (!looking) return
    clearInterval(looking)
    looking = null
  }
  const onVisibility = () => {
    if (document.hidden) {
      stop()
    } else {
      look()
      start()
    }
  }
  const unsubHosts = useHosts.subscribe((s, before) => {
    if (onAnotherComputer(s.state) !== onAnotherComputer(before.state)) look()
  })
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
  look()
  start()
  return () => {
    seq += 1
    unsubHosts()
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    stop()
  }
}

export async function closeElsewhere(session: string): Promise<void> {
  let result: { ok: true } | { ok: false; error: string }
  try {
    const res = await client.request('provider.claude.background.stop.request', { session })
    result =
      res.ok === true
        ? { ok: true }
        : { ok: false, error: typeof res.error === 'string' && res.error ? res.error : 'claude stop failed' }
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  if (result.ok) {
    set((s) => ({ elsewhere: s.elsewhere.filter((x) => x !== session) }))
    notify(t('Closed there: the conversation goes on here'))
  } else {
    notify(tf('Could not close it there: {}', result.error), 'error')
  }
}
