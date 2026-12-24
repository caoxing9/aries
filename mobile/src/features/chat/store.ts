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
  readableName,
  upsertSubagent,
} from '@aries/core/conversation'
import { spaced } from '@aries/core/dictation'
import { type Agent, isRunning } from '@aries/core/model'
import type { Session } from '@aries/core/session'
import { uuid } from '@aries/core/session'
import { CONTEXT_MARK, conversationContext } from '@aries/core/text'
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
  /** By composer key: an agent's id, `new` (a new conversation's box), or `new:<workspace>` (a fork's context). */
  attachments: Record<string, Attachment[]>
  /** What is typed and not sent, by the same key: each chip in it an object character (`OBJECT`). */
  drafts: Record<string, string>
  /** The chips of each draft, in order, one for each object character: `a:<attachment id>`, `m:d:<path>`, `m:f:<path>` or `c:<agent id>`. */
  chips: Record<string, string[]>
  /** Where a change made here (not typed) leaves the caret, by key. */
  carets: Record<string, number>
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
  chips: {},
  carets: {},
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

export const removeAttachment = (key: string, id: string) =>
  patchAttachments(key, (list) => list.filter((a) => a.id !== id))
export const clearAttachments = (key: string) => set((s) => ({ attachments: { ...s.attachments, [key]: [] } }))

// ---------------------------------------------------------------------------
// Drafts: text with chips in it, as the Mac's composer has them

/** The key of a new conversation's draft (its text, its chips and what they stand for). */
export const NEW_DRAFT = 'new'

/** What a chip stands on in a draft's text (U+FFFC, as the native text view has an attachment). */
export const OBJECT = '\uFFFC'

const objects = (text: string): number => text.split(OBJECT).length - 1

/** A chip's key: an attachment's. */
export const attachmentChip = (id: string) => `a:${id}`
/** A chip's key: an `@` path's. */
export const mentionChip = (path: string, dir: boolean) => `m:${dir ? 'd' : 'f'}:${path}`
/** A chip's key: another conversation's. */
export const conversationChip = (agentId: string) => `c:${agentId}`
/** What a chip's key says. */
export function chipOf(
  key: string,
):
  | { kind: 'attachment'; id: string }
  | { kind: 'mention'; path: string; dir: boolean }
  | { kind: 'conversation'; id: string }
  | null {
  if (key.startsWith('c:')) return { kind: 'conversation', id: key.slice(2) }
  if (key.startsWith('a:')) return { kind: 'attachment', id: key.slice(2) }
  if (key.startsWith('m:d:') || key.startsWith('m:f:'))
    return { kind: 'mention', path: key.slice(4), dir: key[2] === 'd' }
  return null
}

/** An `@` path as the workspace's files take it: within the workspace, without a trailing slash. */
export function mentionPath(cwd: string | undefined, path: string): string {
  const root = cwd?.replace(/\/+$/, '')
  const inside = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path
  return inside.replace(/\/+$/, '') || '.'
}

/** A chip's name as a message has it in brackets. */
export const bracketName = (name: string): string => name.replace(/[[\]\n]/g, ' ').trim()

/** A fork's conversation stands beside the draft, not in it. */
const chipped = (a: Attachment): boolean => !(a.kind === 'file' && a.context)

/** Maximum recent attachments retained for composer undo before oldest entries are evicted. */
export const MAX_KEPT_ATTACHMENTS = 20

/** Recent attachments made in this run, by id (LRU-capped): a chip undone back finds its attachment here. */
const kept = new Map<string, Attachment>()

function keepAttachment(a: Attachment): void {
  kept.delete(a.id)
  kept.set(a.id, a)
  while (kept.size > MAX_KEPT_ATTACHMENTS) {
    const oldest = kept.keys().next().value
    if (oldest === undefined) break
    kept.delete(oldest)
  }
}

/** Where each composer's caret was last, by key: chips added from the menu go there. */
const lastCarets = new Map<string, number>()
export const noteCaret = (key: string, at: number) => lastCarets.set(key, at)

/** The store's attachments of `key` as its chips say: in their order, those deleted taken out (an undo brings them back). */
function syncAttachments(key: string): void {
  const ids = [...new Set((get().chips[key] ?? []).flatMap((k) => (k.startsWith('a:') ? [k.slice(2)] : [])))]
  const now = attachmentsOf(key)
  now.forEach(keepAttachment)
  const byId = new Map(now.map((a) => [a.id, a]))
  const next = [
    ...now.filter((a) => !chipped(a)),
    ...ids.flatMap((id) => {
      const a = byId.get(id) ?? kept.get(id)
      if (a) keepAttachment(a)
      return a ? [a] : []
    }),
  ]
  if (next.length === now.length && next.every((a, i) => a === now[i])) return
  set((s) => ({ attachments: { ...s.attachments, [key]: next } }))
}

/** Words in place of the draft (made here, not typed): the chips the text still has room for kept, the caret at `caret` (else the end). */
export function setDraft(key: string, text: string, caret?: number): void {
  set((s) => ({
    drafts: { ...s.drafts, [key]: text },
    chips: { ...s.chips, [key]: (s.chips[key] ?? []).slice(0, objects(text)) },
    carets: { ...s.carets, [key]: caret ?? text.length },
  }))
  syncAttachments(key)
}

/** The draft as typed in the native box: its text and its chips. */
export function draftTyped(key: string, text: string, keys: string[]): void {
  set((s) => ({ drafts: { ...s.drafts, [key]: text }, chips: { ...s.chips, [key]: keys } }))
  syncAttachments(key)
}

/** Chips put in the draft at `at` (else where the caret was), the caret after them. */
export function insertChips(key: string, keys: string[], at?: number): void {
  if (!keys.length) return
  const text = get().drafts[key] ?? ''
  const list = get().chips[key] ?? []
  const pos = Math.min(Math.max(at ?? lastCarets.get(key) ?? text.length, 0), text.length)
  const before = text.slice(0, pos)
  const index = objects(before)
  const caret = pos + keys.length
  lastCarets.set(key, caret)
  set((s) => ({
    drafts: { ...s.drafts, [key]: before + OBJECT.repeat(keys.length) + text.slice(pos) },
    chips: { ...s.chips, [key]: [...list.slice(0, index), ...keys, ...list.slice(index)] },
    carets: { ...s.carets, [key]: caret },
  }))
}

/** Words put in the draft where the caret was (the + menu's Paste), the caret after them. */
export function insertText(key: string, words: string): void {
  const text = get().drafts[key] ?? ''
  const pos = Math.min(Math.max(lastCarets.get(key) ?? text.length, 0), text.length)
  const clean = words.replaceAll(OBJECT, '')
  lastCarets.set(key, pos + clean.length)
  setDraft(key, text.slice(0, pos) + clean + text.slice(pos), pos + clean.length)
}

/** What was dictated put in the draft where the caret was, spaced from the word before it. */
export function insertSaid(key: string, words: string): void {
  const text = get().drafts[key] ?? ''
  const pos = Math.min(Math.max(lastCarets.get(key) ?? text.length, 0), text.length)
  insertText(key, spaced(text.slice(Math.max(0, pos - 1), pos), words))
}

/** `from..to` of the draft (an `@` and what follows it) replaced by a chip and a space. */
function pickChip(key: string, from: number, to: number, chip: string): void {
  const text = get().drafts[key] ?? ''
  const list = get().chips[key] ?? []
  const index = objects(text.slice(0, from))
  const gone = objects(text.slice(from, to))
  const after = text.slice(to).replace(/^ /, '')
  const caret = from + 2
  lastCarets.set(key, caret)
  set((s) => ({
    drafts: { ...s.drafts, [key]: `${text.slice(0, from)}${OBJECT} ${after}` },
    chips: { ...s.chips, [key]: [...list.slice(0, index), chip, ...list.slice(index + gone)] },
    carets: { ...s.carets, [key]: caret },
  }))
  syncAttachments(key)
}

/** What was typed after an `@` replaced by a path's chip. */
export const pickMention = (key: string, from: number, to: number, path: string, dir: boolean): void =>
  pickChip(key, from, to, mentionChip(path, dir))

/** What was typed after an `@` replaced by another conversation's chip; its words are asked for, to go with the message. */
export function pickConversation(key: string, from: number, to: number, agentId: string): void {
  pickChip(key, from, to, conversationChip(agentId))
  reads.delete(agentId)
  readConversation(agentId)
}

/** The message draft `key` makes: each attachment a `[name]` where it stood, each path `@path`, another conversation `《its name》`. */
export function messageOf(key: string): string {
  const text = get().drafts[key] ?? ''
  const keys = get().chips[key] ?? []
  const byId = new Map(attachmentsOf(key).map((a) => [a.id, a]))
  let out = ''
  let i = 0
  for (const ch of text) {
    if (ch !== OBJECT) {
      out += ch
      continue
    }
    const chip = chipOf(keys[i++] ?? '')
    if (chip?.kind === 'attachment') {
      const a = byId.get(chip.id)
      if (a) out += `[${bracketName(a.name)}]`
    } else if (chip?.kind === 'mention') {
      out += `@${chip.path}`
    } else if (chip?.kind === 'conversation') {
      const title = agentNamed(chip.id)?.title
      if (title) out += `《${title}》`
    }
  }
  return out
}

/**
 * A sent message's text back in a draft: each `[name]` of `list` its chip again (those it does not name, at the end),
 * and each `《name》` of `conversations`.
 */
export function chipsFromNames(
  text: string,
  list: { id: string; name: string }[],
  conversations: { id: string; name: string }[] = [],
): { text: string; keys: string[] } {
  const free = [...list]
  const keys: string[] = []
  const names = /\[([^[\]\n]{1,160})\]|《([^《》\n]{1,200})》/g
  const out = text.replaceAll(OBJECT, '').replace(names, (whole, name?: string, title?: string) => {
    if (title !== undefined) {
      const named = conversations.find((c) => c.name === title)
      if (!named) return whole
      keys.push(conversationChip(named.id))
      return OBJECT
    }
    const at = free.findIndex((a) => bracketName(a.name) === name)
    if (at < 0) return whole
    keys.push(attachmentChip(free[at].id))
    free.splice(at, 1)
    return OBJECT
  })
  if (!free.length) return { text: out, keys }
  const gap = out && !/\s$/.test(out) ? ' ' : ''
  return { text: out + gap + OBJECT.repeat(free.length), keys: [...keys, ...free.map((a) => attachmentChip(a.id))] }
}

/** A picture picked or taken (base64, as the service takes it): its chip where the caret is. */
export function addImage(key: string, image: { name: string; mime: string; data: string; uri: string }): void {
  const id = uuid()
  patchAttachments(key, (list) => [
    ...list,
    {
      id,
      kind: 'image',
      ...image,
      name: readableName(
        image.name,
        'image',
        attachmentsOf(key).map((a) => a.name),
      ),
    },
  ])
  insertChips(key, [attachmentChip(id)])
}

const uploads = new Map<string, (result: { file?: Json; error?: string }) => void>()

/** A file picked: uploaded to the service (the request, then its bytes in binary frames under its id). */
export async function addFile(key: string, file: { name: string; mime: string; bytes: Uint8Array }): Promise<void> {
  const id = uuid()
  const name = readableName(
    file.name,
    'file',
    attachmentsOf(key).map((a) => a.name),
  )
  const mark = (patch: Partial<Extract<Attachment, { kind: 'file' }>>) => {
    const was = kept.get(id)
    if (was?.kind === 'file') keepAttachment({ ...was, ...patch })
    patchAttachments(key, (list) => list.map((a) => (a.id === id && a.kind === 'file' ? { ...a, ...patch } : a)))
  }
  if (file.bytes.length > UPLOAD_LIMIT) {
    notify(tf('“{}” is too large to attach', name), 'error')
    return
  }
  patchAttachments(key, (list) => [
    ...list,
    { id, kind: 'file', name, mime: file.mime, size: file.bytes.length, status: 'uploading' },
  ])
  insertChips(key, [attachmentChip(id)])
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
    client.send('file.upload.request', {
      requestId: id,
      fileName: name,
      mimeType: file.mime,
      size: file.bytes.length,
      modifiedAt,
    })
    for (const frame of fileFrames(id, name, file.mime, modifiedAt, file.bytes)) client.sendBinary(frame)
  })
  if (!attachmentsOf(key).some((a) => a.id === id)) {
    const was = kept.get(id)
    if (was?.kind === 'file')
      keepAttachment({ ...was, ...(result.file ? { status: 'ready', file: result.file } : { status: 'failed' }) })
    return
  }
  if (result.file) mark({ status: 'ready', file: result.file })
  else {
    mark({ status: 'failed' })
    notify(tf('Could not upload “{}”: {}', name, result.error ?? ''), 'error')
  }
}

export const uploading = (key: string): boolean =>
  attachmentsOf(key).some((a) => a.kind === 'file' && a.status === 'uploading')

/** What a draft has to send: words, or something attached. */
export const hasContent = (key: string): boolean => !!messageOf(key).trim() || attachmentsOf(key).length > 0

export function payloadOf(list: Attachment[]): { images: ImageInput[]; attachments: Json[] } {
  return {
    images: list.flatMap((a) => (a.kind === 'image' ? [{ name: a.name, mime: a.mime, data: a.data }] : [])),
    attachments: list.flatMap((a) => (a.kind === 'file' && a.status === 'ready' && a.file ? [a.file] : [])),
  }
}

export const imagesJson = (images: ImageInput[]): Json[] =>
  images.map((i) => ({ data: i.data, mimeType: i.mime, name: bracketName(i.name) }))

// ---------------------------------------------------------------------------
// Other conversations, mentioned

const agentNamed = (id: string): Agent | undefined => session?.store.getState().agents[id]

/** The conversations draft `key` mentions, each once (those not on this computer left out). */
export function conversationsOf(key: string): { id: string; name: string }[] {
  const ids = new Set((get().chips[key] ?? []).flatMap((k) => (k.startsWith('c:') ? [k.slice(2)] : [])))
  return [...ids].flatMap((id) => {
    const a = agentNamed(id)
    return a ? [{ id, name: a.title }] : []
  })
}

/** How long a message waits for the words of the conversations it mentions; then it goes with those at hand. */
const READ_WAIT = 5_000

/** The mentioned conversations' last pages, asked for since they were picked: most were never opened on this phone. */
const reads = new Map<string, { done: boolean; promise: Promise<void> }>()

function readConversation(id: string): { done: boolean; promise: Promise<void> } {
  const known = reads.get(id)
  if (known) return known
  const read = { done: false, promise: Promise.resolve() }
  read.promise = (session?.loadTimeline(id, { quiet: true }) ?? Promise.resolve())
    .catch(() => {})
    .then(() => {
      read.done = true
    })
  reads.set(id, read)
  return read
}

/** The words of the conversations draft `key` mentions, still on their way: to be waited for before it is sent. Null when they are here. */
export function conversationsComing(key: string): Promise<void> | null {
  const coming = conversationsOf(key)
    .map((c) => readConversation(c.id))
    .filter((r) => !r.done)
  if (!coming.length) return null
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    Promise.all(coming.map((r) => r.promise)).then(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, READ_WAIT)
    }),
  ]).finally(() => clearTimeout(timer))
}

/** `text` with the words of the conversations draft `key` mentions after it, as the Mac sends them. */
export function withConversations(key: string, text: string): string {
  const state = session?.store.getState()
  const contexts = conversationsOf(key).map((c) =>
    conversationContext(state!.agents[c.id], state!.timelines[c.id]?.items ?? []),
  )
  return [text.trimEnd(), ...contexts].filter(Boolean).join('\n\n')
}

// ---------------------------------------------------------------------------
// Sending

/** Sends to a conversation now, carrying what it carries. */
export function deliver(
  agentId: string,
  text: string,
  images: ImageInput[],
  attachments: Json[],
  behavior?: 'steer' | 'interrupt',
): Promise<boolean> {
  const messageId = uuid()
  // The service keeps the words alone: the bubble's pictures are kept here.
  void keepPictures(messageId, images)
  return (
    session?.sendMessage(agentId, textToSend(text, images), {
      messageId,
      images: imagesJson(images),
      attachments,
      activeTurnBehavior: behavior,
    }) ?? Promise.resolve(false)
  )
}

export const nextSendBehavior = () => get().sendNextAs ?? defaultBehavior()

/**
 * The composer's message to an agent, the way the setting (or the choice
 * for this one message) says while it works: into the turn, stopping it
 * first, or queued for its end. Returns whether it went.
 */
export function sendFromComposer(agent: Agent): boolean {
  const key = agent.id
  const words = messageOf(key)
  const list = attachmentsOf(key)
  if (!words.trim() && list.length === 0) return false
  if (uploading(key)) {
    notify('Wait for the files to finish uploading')
    return false
  }
  const { images, attachments } = payloadOf(list)
  const conversations = conversationsOf(key)
  const text = conversations.length ? withConversations(key, words) : words
  const behavior = nextSendBehavior()
  set((s) => ({ sendNextAs: null, held: { ...s.held, [key]: false } }))
  // Drop sent attachments before resetting the draft so `syncAttachments` never stashes sent base64 payloads into `kept`.
  for (const a of list) kept.delete(a.id)
  clearAttachments(key)
  setDraft(key, '', 0)
  const running = isRunning(agent)
  // One waiting on a permission would never end its turn: it is not queued.
  if (running && behavior === 'queue' && agent.pending.length === 0) {
    set((s) => ({
      queues: {
        ...s.queues,
        [key]: enqueue(s.queues[key], { id: uuid(), text: text.trim(), images, attachments, conversations }),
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

/**
 * What a new agent's first message carries from composer `key` (and a fork's
 * conversation, waiting under `contextKey`); null while a file uploads or
 * with nothing to send.
 */
export function firstMessage(
  key: string,
  contextKey?: string,
  text = messageOf(key),
): { prompt: string; images: Json[]; attachments: Json[] } | null {
  const list = [...(contextKey ? attachmentsOf(contextKey).filter((a) => !chipped(a)) : []), ...attachmentsOf(key)]
  if (!text.trim() && list.length === 0) return null
  if (uploading(key)) {
    notify('Wait for the files to finish uploading')
    return null
  }
  const { images, attachments } = payloadOf(list)
  const prompt =
    textToSend(withConversations(key, text), images) ||
    (attachments.length ? 'Read the attached file first, then wait for what I ask next.' : '')
  return { prompt, images: imagesJson(images), attachments }
}

export const setSendNextAs = (behavior: SendBehavior | null) => set({ sendNextAs: behavior })

export const removeFromQueue = (agentId: string, id: string) =>
  set((s) => ({ queues: { ...s.queues, [agentId]: removeQueued(s.queues[agentId], id) } }))

/** A queued message's own words, without those of the conversations it mentions. */
export function queuedWords(item: Queued): string {
  const at = item.conversations?.length ? item.text.indexOf(CONTEXT_MARK) : -1
  return at < 0 ? item.text : item.text.slice(0, at)
}

/** A queued message back in the composer, to be changed and sent again; its text. */
export function editQueued(agentId: string, id: string): string | undefined {
  const item = get().queues[agentId]?.find((q) => q.id === id)
  if (!item) return undefined
  removeFromQueue(agentId, id)
  const back: Attachment[] = [
    ...item.images.map((i) => ({
      id: uuid(),
      kind: 'image' as const,
      name: i.name,
      mime: i.mime,
      data: i.data,
      uri: `data:${i.mime};base64,${i.data}`,
    })),
    ...item.attachments.map((f) => ({
      id: uuid(),
      kind: 'file' as const,
      name: String(f.fileName ?? 'file'),
      mime: String(f.mimeType ?? ''),
      size: Number(f.size ?? 0),
      status: 'ready' as const,
      file: f,
    })),
  ]
  patchAttachments(agentId, (list) => [...list, ...back])
  // Its words with its pictures and files as chips again where it named them, before what was typed since.
  const draft = chipsFromNames(queuedWords(item), back, item.conversations)
  const typed = get().drafts[agentId] ?? ''
  const text = typed ? `${draft.text}\n\n${typed}` : draft.text
  set((s) => ({
    drafts: { ...s.drafts, [agentId]: text },
    chips: { ...s.chips, [agentId]: [...draft.keys, ...(s.chips[agentId] ?? [])] },
    carets: { ...s.carets, [agentId]: draft.text.length },
  }))
  syncAttachments(agentId)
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

/** The command lists being asked for, by conversation: one question at a time. */
const askingCommands = new Set<string>()

/**
 * Asks the service for the commands each time the list opens: it answers
 * from what it keeps unless that is old or was not whole (Codex's skills
 * not listed), so a skill put in since shows. The list known stays shown
 * while it is asked, and when the asking fails.
 */
export function loadCommands(agentId: string): void {
  if (askingCommands.has(agentId) || !session) return
  askingCommands.add(agentId)
  if (!Array.isArray(get().commands[agentId])) set((s) => ({ commands: { ...s.commands, [agentId]: 'loading' } }))
  session.client
    .request('list_commands_request', { agentId }, 60_000)
    .then((p) => set((s) => ({ commands: { ...s.commands, [agentId]: commandsOf(p) } })))
    .catch(() =>
      set((s) => {
        const known = s.commands[agentId]
        return { commands: { ...s.commands, [agentId]: Array.isArray(known) ? known : [] } }
      }),
    )
    .finally(() => askingCommands.delete(agentId))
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
    // Gone from the screen now: the record fetched again after it no longer has the message, and the last
    // message on the screen not in the record would be kept as one sent from here that is still on its way.
    if (mode !== 'files') session?.cutTimeline(agentId, messageId)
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
      const list = uniqueBy(
        Array.isArray(p.subagents) ? p.subagents.map(subagentOf).filter((s): s is Subagent => !!s) : [],
        (s) => s.id,
      )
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

/** Maximum closed sub-agent timelines kept in memory before LRU eviction. */
export const MAX_SUB_TIMELINES = 10

const subWatchCounts = new Map<string, number>()
const subTimelineOrder = new Set<string>()

const touchSubTimeline = (id: string): void => {
  subTimelineOrder.delete(id)
  subTimelineOrder.add(id)
}

function pruneSubTimelines(map: Record<string, SubTimeline>): Record<string, SubTimeline> {
  const keys = Object.keys(map)
  if (keys.length <= MAX_SUB_TIMELINES) return map
  for (const id of keys) {
    if (!subTimelineOrder.has(id)) subTimelineOrder.add(id)
  }
  let next: Record<string, SubTimeline> | null = null
  let remaining = keys.length
  for (const id of [...subTimelineOrder]) {
    if (remaining <= MAX_SUB_TIMELINES) break
    if (!(id in map)) {
      subTimelineOrder.delete(id)
      continue
    }
    if (subWatchCounts.has(id)) continue
    if (!next) next = { ...map }
    delete next[id]
    subTimelineOrder.delete(id)
    remaining -= 1
  }
  return next ?? map
}

function evictSubTimelines(): void {
  const cur = get().subTimelines
  const pruned = pruneSubTimelines(cur)
  if (pruned !== cur) set({ subTimelines: pruned })
}

/** Ref-counted viewer watch for a sub-agent timeline: only watched sub-agents auto-refresh on updates. */
export function watchSubTimeline(id: string): () => void {
  const prev = subWatchCounts.get(id) ?? 0
  subWatchCounts.set(id, prev + 1)
  touchSubTimeline(id)
  let released = false
  return () => {
    if (released) return
    released = true
    const cur = subWatchCounts.get(id) ?? 0
    if (cur <= 1) {
      subWatchCounts.delete(id)
      evictSubTimelines()
    } else {
      subWatchCounts.set(id, cur - 1)
    }
  }
}

export async function loadSubTimeline(parentId: string, id: string, quiet = false): Promise<void> {
  touchSubTimeline(id)
  if (!quiet)
    set((s) => ({
      subTimelines: pruneSubTimelines({
        ...s.subTimelines,
        [id]: { items: s.subTimelines[id]?.items ?? [], loading: true },
      }),
    }))
  try {
    const p =
      (await session?.client.request('agent.provider_subagents.timeline.get.request', {
        parentAgentId: parentId,
        subagentId: id,
        direction: 'tail',
        limit: 300,
      })) ?? {}
    const rows = (Array.isArray(p.rows) ? p.rows : Array.isArray(p.entries) ? p.entries : []) as Json[]
    let items = settled(rows.map((e) => itemOf(e.item ?? e)).filter((i): i is Item => !!i))
    items = items.reduce<Item[]>(
      (out, item) => (item.kind === 'assistant' || item.kind === 'reasoning' ? applyLive(out, item) : [...out, item]),
      [],
    )
    touchSubTimeline(id)
    set((s) => ({ subTimelines: pruneSubTimelines({ ...s.subTimelines, [id]: { items, loading: false } }) }))
  } catch (error) {
    touchSubTimeline(id)
    set((s) => ({
      subTimelines: pruneSubTimelines({
        ...s.subTimelines,
        [id]: { items: s.subTimelines[id]?.items ?? [], loading: false, error: (error as Error).message },
      }),
    }))
  }
}

// ---------------------------------------------------------------------------
// The session in use

const sessionBindListeners = new Set<() => void>()

/** Registers a reset hook invoked whenever the active session changes (host switch). */
export function onSessionBind(fn: () => void): () => void {
  sessionBindListeners.add(fn)
  return () => {
    sessionBindListeners.delete(fn)
  }
}

let unbindSession: (() => void) | null = null

/** Listens to `next` (the session of the host in use): uploads answered, sub-agents and background work, queues sent at a turn's end. */
export function bindSession(next: Session | null): void {
  unbindSession?.()
  unbindSession = null
  session = next
  kept.clear()
  reads.clear()
  subWatchCounts.clear()
  subTimelineOrder.clear()
  for (const fn of sessionBindListeners) {
    try {
      fn()
    } catch {}
  }
  set({ commands: {}, suggestions: null, subagents: {}, subTimelines: {}, background: {} })
  if (!next) return
  const offs: (() => void)[] = []
  offs.push(
    next.onServiceEvent('file.upload.response', (payload) => {
      const id = typeof payload.requestId === 'string' ? payload.requestId : ''
      const done = uploads.get(id)
      if (!done) return
      uploads.delete(id)
      const file = payload.file
      done(
        file && typeof file === 'object' ? { file: file as Json } : { error: String(payload.error ?? 'Upload failed') },
      )
    }),
  )
  offs.push(
    next.onServiceEvent('rpc_error', (payload) => {
      const id = typeof payload.requestId === 'string' ? payload.requestId : ''
      const done = uploads.get(id)
      if (!done) return
      uploads.delete(id)
      done({ error: String(payload.error ?? 'Upload failed') })
    }),
  )
  offs.push(
    next.onServiceEvent('agent.provider_subagents.update', (payload) => {
      if (payload.kind !== 'upsert') return
      const sub = subagentOf(payload.subagent)
      if (!sub?.parentId) return
      set((s) => ({ subagents: { ...s.subagents, [sub.parentId]: upsertSubagent(s.subagents[sub.parentId], sub) } }))
      if (subWatchCounts.has(sub.id)) void loadSubTimeline(sub.parentId, sub.id, true)
    }),
  )
  offs.push(
    next.onServiceEvent('agent.background_work.update', (payload) => {
      const agentId = typeof payload.agentId === 'string' ? payload.agentId : ''
      if (agentId) set((s) => ({ background: { ...s.background, [agentId]: backgroundOf(payload) } }))
    }),
  )
  offs.push(
    next.store.subscribe((s, prev) => {
      if (s.agents !== prev.agents) flushQueues()
    }),
  )
  unbindSession = () => {
    for (const off of offs) off()
  }
}

// ---------------------------------------------------------------------------
// Archive, with a way back

/**
 * Archives the conversation and says so, with Undo on the notice: the service restores it (with its workspace).
 * `on`: the session of the computer it is on, when that is not the one in use.
 */
export async function archiveWithUndo(agentId: string, on?: Session | null): Promise<boolean> {
  const s = on ?? session
  if (!s) return false
  const ok = await s.archiveAgent(agentId)
  if (ok)
    notify('Archived', 'info', {
      label: 'Undo',
      run: () =>
        void s.client
          .request('refresh_agent_request', { agentId, restore: true })
          .catch((error: unknown) => failed('Could not restore the conversation')(error)),
    })
  return ok
}
