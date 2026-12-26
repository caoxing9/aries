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
import { type Agent, isBusyOrWaiting, isRunning } from '@aries/core/model'
import type { Session } from '@aries/core/session'
import { uuid } from '@aries/core/session'
import { CONTEXT_MARK, conversationContext } from '@aries/core/text'
import { type Item, itemOf, settled } from '@aries/core/timeline'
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
      file?: Json
      context?: boolean
    }

export interface SubTimeline {
  items: Item[]
  loading: boolean
  error?: string
}

interface ChatState {
  attachments: Record<string, Attachment[]>
  drafts: Record<string, string>
  chips: Record<string, string[]>
  carets: Record<string, number>
  queues: Record<string, Queued[]>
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
let defaultBehavior: () => SendBehavior = () => 'steer'
export const setDefaultBehavior = (fn: () => SendBehavior) => {
  defaultBehavior = fn
}

const failed = (what: string) => (error: unknown) => notify(`${what}: ${(error as Error).message}`, 'error')

export const attachmentsOf = (key: string): Attachment[] => get().attachments[key] ?? []

function patchAttachments(key: string, patch: (list: Attachment[]) => Attachment[]): void {
  set((s) => ({ attachments: { ...s.attachments, [key]: patch(s.attachments[key] ?? []) } }))
}

export const removeAttachment = (key: string, id: string) =>
  patchAttachments(key, (list) => list.filter((a) => a.id !== id))
export const clearAttachments = (key: string) => set((s) => ({ attachments: { ...s.attachments, [key]: [] } }))

export const NEW_DRAFT = 'new'

export const OBJECT = '\uFFFC'

const objects = (text: string): number => text.split(OBJECT).length - 1

export const attachmentChip = (id: string) => `a:${id}`
export const mentionChip = (path: string, dir: boolean) => `m:${dir ? 'd' : 'f'}:${path}`
export const conversationChip = (agentId: string) => `c:${agentId}`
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

export function mentionPath(cwd: string | undefined, path: string): string {
  const root = cwd?.replace(/\/+$/, '')
  const inside = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path
  return inside.replace(/\/+$/, '') || '.'
}

export const bracketName = (name: string): string => name.replace(/[[\]\n]/g, ' ').trim()

const chipped = (a: Attachment): boolean => !(a.kind === 'file' && a.context)

export const MAX_KEPT_ATTACHMENTS = 20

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

const MAX_CARETS = 64
const lastCarets = new Map<string, number>()
export const noteCaret = (key: string, at: number) => {
  lastCarets.delete(key)
  lastCarets.set(key, at)
  while (lastCarets.size > MAX_CARETS) {
    const oldest = lastCarets.keys().next().value
    if (oldest === undefined) break
    lastCarets.delete(oldest)
  }
}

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

export function setDraft(key: string, text: string, caret?: number): void {
  set((s) => ({
    drafts: { ...s.drafts, [key]: text },
    chips: { ...s.chips, [key]: (s.chips[key] ?? []).slice(0, objects(text)) },
    carets: { ...s.carets, [key]: caret ?? text.length },
  }))
  syncAttachments(key)
}

export function draftTyped(key: string, text: string, keys: string[]): void {
  set((s) => ({ drafts: { ...s.drafts, [key]: text }, chips: { ...s.chips, [key]: keys } }))
  syncAttachments(key)
}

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

export function insertText(key: string, words: string): void {
  const text = get().drafts[key] ?? ''
  const pos = Math.min(Math.max(lastCarets.get(key) ?? text.length, 0), text.length)
  const clean = words.replaceAll(OBJECT, '')
  lastCarets.set(key, pos + clean.length)
  setDraft(key, text.slice(0, pos) + clean + text.slice(pos), pos + clean.length)
}

export function insertSaid(key: string, words: string): void {
  const text = get().drafts[key] ?? ''
  const pos = Math.min(Math.max(lastCarets.get(key) ?? text.length, 0), text.length)
  insertText(key, spaced(text.slice(Math.max(0, pos - 1), pos), words))
}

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

export const pickMention = (key: string, from: number, to: number, path: string, dir: boolean): void =>
  pickChip(key, from, to, mentionChip(path, dir))

export function pickConversation(key: string, from: number, to: number, agentId: string): void {
  pickChip(key, from, to, conversationChip(agentId))
  reads.delete(agentId)
  readConversation(agentId)
}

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

export function payloadOf(list: Attachment[]): { images: ImageInput[]; attachments: Json[] } {
  return {
    images: list.flatMap((a) => (a.kind === 'image' ? [{ name: a.name, mime: a.mime, data: a.data }] : [])),
    attachments: list.flatMap((a) => (a.kind === 'file' && a.status === 'ready' && a.file ? [a.file] : [])),
  }
}

export const imagesJson = (images: ImageInput[]): Json[] =>
  images.map((i) => ({ data: i.data, mimeType: i.mime, name: bracketName(i.name) }))

const agentNamed = (id: string): Agent | undefined => session?.store.getState().agents[id]

export function conversationsOf(key: string): { id: string; name: string }[] {
  const ids = new Set((get().chips[key] ?? []).flatMap((k) => (k.startsWith('c:') ? [k.slice(2)] : [])))
  return [...ids].flatMap((id) => {
    const a = agentNamed(id)
    return a ? [{ id, name: a.title }] : []
  })
}

const READ_WAIT = 5_000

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

export function withConversations(key: string, text: string): string {
  const state = session?.store.getState()
  const contexts = conversationsOf(key).map((c) =>
    conversationContext(state!.agents[c.id], state!.timelines[c.id]?.items ?? []),
  )
  return [text.trimEnd(), ...contexts].filter(Boolean).join('\n\n')
}

export function deliver(
  agentId: string,
  text: string,
  images: ImageInput[],
  attachments: Json[],
  behavior?: 'steer' | 'interrupt',
): Promise<boolean> {
  const messageId = uuid()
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
  set({ sendNextAs: null })
  for (const a of list) kept.delete(a.id)
  clearAttachments(key)
  setDraft(key, '', 0)
  const running = isRunning(agent)
  const busy = isBusyOrWaiting(agent)
  if (busy && behavior === 'queue' && agent.pending.length === 0) {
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

export function queuedWords(item: Queued): string {
  const at = item.conversations?.length ? item.text.indexOf(CONTEXT_MARK) : -1
  return at < 0 ? item.text : item.text.slice(0, at)
}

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

export function steerNow(agent: Agent, id: string): void {
  const item = get().queues[agent.id]?.find((q) => q.id === id)
  if (!item) return
  removeFromQueue(agent.id, id)
  void deliver(agent.id, item.text, item.images, item.attachments, isRunning(agent) ? 'steer' : undefined)
}

const flushing = new Set<string>()

function flushQueues(): void {
  const { queues } = get()
  const agents = session?.store.getState().agents ?? {}
  for (const [agentId, list] of Object.entries(queues)) {
    const agent = agents[agentId]
    if (!list.length || !agent || flushing.has(agentId)) continue
    if (isBusyOrWaiting(agent) || agent.pending.length > 0) continue
    const [next, rest] = takeNext(list)
    if (!next) continue
    flushing.add(agentId)
    set((s) => ({ queues: { ...s.queues, [agentId]: rest } }))
    void deliver(agentId, next.text, next.images, next.attachments).finally(() => flushing.delete(agentId))
  }
}

useChat.subscribe((s, prev) => {
  if (s.queues !== prev.queues) flushQueues()
})

const askingCommands = new Set<string>()

export function loadCommands(agentId: string): void {
  if (askingCommands.has(agentId) || !session) return
  askingCommands.add(agentId)
  if (!Array.isArray(get().commands[agentId]))
    set((s) => ({ commands: capRecord({ ...s.commands, [agentId]: 'loading' }, MAX_AGENT_CHAT_CACHE, agentId) }))
  session.client
    .request('list_commands_request', { agentId }, 60_000)
    .then((p) =>
      set((s) => ({ commands: capRecord({ ...s.commands, [agentId]: commandsOf(p) }, MAX_AGENT_CHAT_CACHE, agentId) })),
    )
    .catch(() =>
      set((s) => {
        const known = s.commands[agentId]
        return {
          commands: capRecord(
            { ...s.commands, [agentId]: Array.isArray(known) ? known : [] },
            MAX_AGENT_CHAT_CACHE,
            agentId,
          ),
        }
      }),
    )
    .finally(() => askingCommands.delete(agentId))
}

let asked = 0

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

export async function rewind(agentId: string, messageId: string, mode: RewindMode): Promise<boolean> {
  try {
    await session?.client.request('agent.rewind.request', { agentId, messageId, mode }, 120_000)
    if (mode !== 'files') session?.cutTimeline(agentId, messageId)
    notify(mode === 'files' ? 'Files rewound' : 'Rewound')
    return true
  } catch (error) {
    failed('Rewind failed')(error)
    return false
  }
}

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

export const MAX_SUB_TIMELINES = 10
export const MAX_AGENT_CHAT_CACHE = 40

const subWatchCounts = new Map<string, number>()
const subTimelineOrder = new Set<string>()
const loadingSubTimelines = new Set<string>()

export function mergeSubTimelineItems(items: readonly Item[]): Item[] {
  const out: Item[] = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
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

function capRecord<T>(map: Record<string, T>, max: number, keepKey?: string): Record<string, T> {
  const keys = Object.keys(map)
  if (keys.length <= max) return map
  const next = { ...map }
  let remaining = keys.length
  for (const key of keys) {
    if (remaining <= max) break
    if (key === keepKey) continue
    delete next[key]
    remaining -= 1
  }
  return next
}

export function pruneAgentChatState(agentId: string): void {
  lastCarets.delete(agentId)
  reads.delete(agentId)
  set((s) => {
    const hasDraft = agentId in s.drafts
    const hasChips = agentId in s.chips
    const hasCarets = agentId in s.carets
    const hasAttach = agentId in s.attachments
    const hasQueues = agentId in s.queues
    const hasCommands = agentId in s.commands
    const hasSubs = agentId in s.subagents
    const hasBg = agentId in s.background
    if (!hasDraft && !hasChips && !hasCarets && !hasAttach && !hasQueues && !hasCommands && !hasSubs && !hasBg) {
      return s
    }
    const patch: Partial<ChatState> = {}
    if (hasDraft) {
      const { [agentId]: _d, ...rest } = s.drafts
      patch.drafts = rest
    }
    if (hasChips) {
      const { [agentId]: _c, ...rest } = s.chips
      patch.chips = rest
    }
    if (hasCarets) {
      const { [agentId]: _ca, ...rest } = s.carets
      patch.carets = rest
    }
    if (hasAttach) {
      for (const a of s.attachments[agentId] ?? []) kept.delete(a.id)
      const { [agentId]: _a, ...rest } = s.attachments
      patch.attachments = rest
    }
    if (hasQueues) {
      const { [agentId]: _q, ...rest } = s.queues
      patch.queues = rest
    }
    if (hasCommands) {
      const { [agentId]: _cm, ...rest } = s.commands
      patch.commands = rest
    }
    if (hasSubs) {
      const { [agentId]: _sb, ...rest } = s.subagents
      patch.subagents = rest
    }
    if (hasBg) {
      const { [agentId]: _bg, ...rest } = s.background
      patch.background = rest
    }
    return patch
  })
}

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
  if (quiet && loadingSubTimelines.has(id)) return
  loadingSubTimelines.add(id)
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
    const items = mergeSubTimelineItems(settled(rows.map((e) => itemOf(e.item ?? e)).filter((i): i is Item => !!i)))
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
  } finally {
    loadingSubTimelines.delete(id)
  }
}

const sessionBindListeners = new Set<() => void>()

export function onSessionBind(fn: () => void): () => void {
  sessionBindListeners.add(fn)
  return () => {
    sessionBindListeners.delete(fn)
  }
}

let unbindSession: (() => void) | null = null

export function bindSession(next: Session | null): void {
  unbindSession?.()
  unbindSession = null
  session = next
  kept.clear()
  reads.clear()
  lastCarets.clear()
  subWatchCounts.clear()
  subTimelineOrder.clear()
  loadingSubTimelines.clear()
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
      set((s) => ({
        subagents: capRecord(
          { ...s.subagents, [sub.parentId]: upsertSubagent(s.subagents[sub.parentId], sub) },
          MAX_AGENT_CHAT_CACHE,
          sub.parentId,
        ),
      }))
      if (subWatchCounts.has(sub.id)) void loadSubTimeline(sub.parentId, sub.id, true)
    }),
  )
  offs.push(
    next.onServiceEvent('agent.background_work.update', (payload) => {
      const agentId = typeof payload.agentId === 'string' ? payload.agentId : ''
      if (agentId)
        set((s) => ({
          background: capRecord({ ...s.background, [agentId]: backgroundOf(payload) }, MAX_AGENT_CHAT_CACHE, agentId),
        }))
    }),
  )
  offs.push(
    next.store.subscribe((s, prev) => {
      if (s.agents !== prev.agents) {
        flushQueues()
        if (s.loaded) {
          for (const [id, before] of Object.entries(prev.agents)) {
            const after = s.agents[id]
            if (!after || (after.archived && !before.archived)) pruneAgentChatState(id)
          }
        }
      }
    }),
  )
  unbindSession = () => {
    for (const off of offs) off()
  }
}

export async function archiveWithUndo(agentId: string, on?: Session | null): Promise<boolean> {
  const s = on ?? session
  if (!s) return false
  const ok = await s.archiveAgent(agentId)
  if (ok) {
    pruneAgentChatState(agentId)
    notify('Archived', 'info', {
      label: 'Undo',
      run: () =>
        void s.client
          .request('refresh_agent_request', { agentId, restore: true })
          .catch((error: unknown) => failed('Could not restore the conversation')(error)),
    })
  }
  return ok
}
