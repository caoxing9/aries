import { create } from 'zustand'
import { t, tf } from '@/i18n'
import { type Agent, isRunning } from '@aries/core/model'
import type { Item } from '@aries/core/timeline'
import { useSettings } from '@/store/settings'
import { clearEmptyPictures, notesOf, quotesOf, takeNotes, takeQuotes } from '../timeline/store'
import { messageWords, withNotes, withQuotes } from '@aries/core/text'
import { client, draftAgent, isNewComposer, notify, session, useApp } from '@/store/app'
import { isMainWindow } from '@/lib/window'
import { share } from '@/store/share'
import { onAnotherComputer, useHosts } from '../hosts/store'
import {
  capRecord,
  type ImageInput,
  imagesJson,
  isImageMime,
  mergeSubTimelineItems,
  messagePictures,
  readableName,
  type SubTimeline,
  subTimelineKey,
  textToSend,
  UPLOAD_LIMIT,
} from '@aries/core/conversation'
import {
  type ChatAttachment,
  commandsKey,
  type ConversationCoreState,
  createConversationStore,
  emptyConversationCore,
} from '@aries/core/conversationStore'

type Json = Record<string, unknown>

export type Attachment = ChatAttachment<{ url: string }>

export interface Sent {
  thumbs: string[]
  images: string[]
  imageNames: string[]
  files: string[]
}

export type { SubTimeline }
export { capRecord, commandsKey, imagesJson, mergeSubTimelineItems, subTimelineKey }

interface ConversationState extends ConversationCoreState<{ url: string }> {
  openSub: { parentId: string; id: string } | null
  sent: Record<string, Sent>
  sentByText: Record<string, Sent>
  elsewhere: string[]
}

const SENT_KEY = 'aries.sentPictures'
const SENT_KEPT = 80
const SENT_FULL_KEPT = 6
const MAX_SUB_TIMELINES = 20
const IMAGE_INLINE_MAX = 5 * 1024 * 1024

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
  ...emptyConversationCore<{ url: string }>(),
  openSub: null,
  elsewhere: [],
  ...loadSent(),
}))

const set = useConversation.setState
const get = useConversation.getState

const sentOwner = new Map<string, string>()
const sentPersisted = new Set<string>()
const fullImageLru = new Set<string>()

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

const conv = createConversationStore<{ url: string }>({
  store: useConversation,
  notify,
  defaultBehavior: () => useSettings.getState().sendBehavior,
  canFlushQueues: () => isMainWindow,
  maxSubTimelines: MAX_SUB_TIMELINES,
  keepSubTimelineKey: () => {
    const open = useConversation.getState().openSub
    return open ? subTimelineKey(open.parentId, open.id) : undefined
  },
  onDeliver: ({ agentId, messageId, text, images, fileNames }) => {
    void keepSent(messageId, text, images, fileNames, agentId)
  },
  onDelivered: ({ messageId, text, ok }) => {
    if (ok) markSentPersisted(messageId, text)
  },
  onSubagentsRemoved: (parentId, ids) => {
    set((s) => (s.openSub && s.openSub.parentId === parentId && ids.has(s.openSub.id) ? { openSub: null } : s))
  },
  onAgentsPruned: (removed) => {
    const removedSentIds: string[] = []
    for (const [msgId, owner] of sentOwner) {
      if (removed.has(owner)) removedSentIds.push(msgId)
    }
    for (const msgId of removedSentIds) {
      sentOwner.delete(msgId)
      sentPersisted.delete(msgId)
      fullImageLru.delete(msgId)
    }
    let sentChanged = false
    set((s) => {
      const dropOpenSub = !!s.openSub && removed.has(s.openSub.parentId)
      let sent = s.sent
      let sentByText = s.sentByText
      if (removedSentIds.length > 0) {
        const goneEntries = new Set<Sent>()
        for (const msgId of removedSentIds) {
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
      if (!dropOpenSub && !sentChanged) return s
      return {
        ...(dropOpenSub ? { openSub: null } : {}),
        ...(sentChanged ? { sent, sentByText } : {}),
      }
    })
    if (sentChanged) saveSent()
  },
})

conv.bindSession(session)

share('composers', useConversation, { keys: ['attachments', 'queues', 'held'], own: isNewComposer })
share('sent', useConversation, { keys: ['sent', 'sentByText'], late: true })

if (typeof window !== 'undefined' && isMainWindow)
  window.aries?.onWindowClosed?.(() => conv.markOrphanedUploadsFailed(isNewComposer))

export const {
  attachmentsOf,
  removeAttachment,
  clearAttachments,
  putAttachments,
  uploading,
  payloadOf,
  deliver,
  sendQueued,
  takeQueuedForEdit,
  setSendNextAs,
  removeFromQueue,
  holdQueue,
  loadCommands,
  suggestFiles,
  rewind,
  loadAgentWork,
  deleteSubagent,
  cleanupSettledSubagents,
  stopBackground,
  loadSubTimeline,
} = conv

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'))
    reader.readAsDataURL(file)
  })
}

const namesIn = (key: string): string[] => attachmentsOf(key).map((a) => a.name)

async function uploadFile(key: string, file: File): Promise<void> {
  const id = crypto.randomUUID()
  const name = readableName(file.name, 'file', namesIn(key))
  const mime = file.type || 'application/octet-stream'
  if (file.size > UPLOAD_LIMIT) {
    notify(tf('“{}” is too large to attach', name), 'error')
    return
  }
  conv.patchAttachments(key, (list) => [
    ...list,
    { id, kind: 'file', name, mime, size: file.size, status: 'uploading' },
  ])
  if (client.state.status !== 'open') {
    await conv.uploadFileBytes(key, { id, name, mime, bytes: new Uint8Array(0), insert: 'skip' })
    return
  }
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await file.arrayBuffer())
  } catch (error) {
    if (!attachmentsOf(key).some((a) => a.id === id)) return
    conv.patchAttachments(key, (list) =>
      list.map((a) => (a.id === id && a.kind === 'file' ? { ...a, status: 'failed' } : a)),
    )
    notify(tf('Could not upload “{}”: {}', name, (error as Error).message), 'error')
    return
  }
  if (!attachmentsOf(key).some((a) => a.id === id)) return
  const modifiedAt = new Date(file.lastModified || Date.now()).toISOString()
  await conv.uploadFileBytes(key, { id, name, mime, bytes, modifiedAt, insert: 'skip' })
}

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
      conv.patchAttachments(key, (list) => [
        ...list,
        { id: crypto.randomUUID(), kind: 'image', name, mime, data: url.slice(url.indexOf(',') + 1), url },
      ])
      continue
    }
    void uploadFile(key, file)
  }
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

export function sendFromComposer(agent: Agent, text: string, conversations?: { id: string; name: string }[]): boolean {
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
  const body = conversations?.length ? messageWords(text) : text
  const quotes = takeQuotes(agent.id)
  if (quotes.length) text = withQuotes(quotes, text)
  const notes = takeNotes(agent.id)
  if (notes.length) text = withNotes(notes, text)
  const { images, attachments } = payloadOf(list)
  clearAttachments(key)
  conv.sendOrQueue(agent, {
    text,
    images,
    attachments,
    ...(conversations?.length ? { conversations } : {}),
    ...(notes.length || quotes.length ? { draft: { body, notes, quotes } } : {}),
  })
  return true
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
  if (!(await conv.rewind(agent.id, item.messageId, 'conversation'))) return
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
  const key = await conv.fork(agent)
  if (key && agent.workspaceId) draftAgent(agent.workspaceId)
}

export function openSubagent(parentId: string, id: string): void {
  set({ openSub: { parentId, id } })
  void conv.loadSubTimeline(parentId, id)
}

export function closeSubagent(): void {
  set({ openSub: null })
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

export async function closeElsewhere(sessionId: string): Promise<void> {
  let result: { ok: true } | { ok: false; error: string }
  try {
    const res = await client.request('provider.claude.background.stop.request', { session: sessionId })
    result =
      res.ok === true
        ? { ok: true }
        : { ok: false, error: typeof res.error === 'string' && res.error ? res.error : 'claude stop failed' }
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  if (result.ok) {
    set((s) => ({ elsewhere: s.elsewhere.filter((x) => x !== sessionId) }))
    notify(t('Closed there: the conversation goes on here'))
  } else {
    notify(tf('Could not close it there: {}', result.error), 'error')
  }
}
