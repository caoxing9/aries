import { create } from 'zustand'
import {
  bracketName,
  imagesJson,
  mergeSubTimelineItems,
  type Queued,
  readableName,
  type SendBehavior,
  type SubTimeline,
  subTimelineKey,
  textToSend,
} from '@aries/core/conversation'
import {
  type ChatAttachment,
  type ConversationCoreState,
  createConversationStore,
  emptyConversationCore,
} from '@aries/core/conversationStore'
import { spaced } from '@aries/core/dictation'
import { type Agent, isRunning } from '@aries/core/model'
import { type Session, uuid } from '@aries/core/session'
import { CONTEXT_MARK, conversationContext } from '@aries/core/text'
import { notify } from '@/lib/notice'
import { keepPictures } from '@/lib/pictures'

type Json = Record<string, unknown>

export { bracketName, imagesJson, mergeSubTimelineItems, subTimelineKey, type SendBehavior, type SubTimeline }

export type Attachment = ChatAttachment<{ uri: string }>

interface ChatState extends ConversationCoreState<{ uri: string }> {
  drafts: Record<string, string>
  chips: Record<string, string[]>
  carets: Record<string, number>
}

export const MAX_SUB_TIMELINES = 10
export const MAX_AGENT_CHAT_CACHE = 40
export const MAX_KEPT_ATTACHMENTS = 20

const MAX_CARETS = 64
const READ_WAIT = 5_000

export const NEW_DRAFT = 'new'
export const OBJECT = '\uFFFC'

export const useChat = create<ChatState>(() => ({
  ...emptyConversationCore<{ uri: string }>(),
  drafts: {},
  chips: {},
  carets: {},
}))

const set = useChat.setState
const get = useChat.getState

let defaultBehavior: () => SendBehavior = () => 'steer'
export const setDefaultBehavior = (fn: () => SendBehavior) => {
  defaultBehavior = fn
}

const kept = new Map<string, Attachment>()
const lastCarets = new Map<string, number>()
const reads = new Map<string, { done: boolean; promise: Promise<void> }>()

function keepAttachment(a: Attachment): void {
  kept.delete(a.id)
  kept.set(a.id, a)
  while (kept.size > MAX_KEPT_ATTACHMENTS) {
    const oldest = kept.keys().next().value
    if (oldest === undefined) break
    kept.delete(oldest)
  }
}

function dropKeys<T>(record: Record<string, T>, removed: ReadonlySet<string>): [Record<string, T>, boolean] {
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

const conv = createConversationStore<{ uri: string }>({
  store: useChat,
  notify,
  defaultBehavior: () => defaultBehavior(),
  maxSubTimelines: MAX_SUB_TIMELINES,
  maxAgentCache: MAX_AGENT_CHAT_CACHE,
  pruneArchived: true,
  onDeliver: ({ messageId, images }) => {
    void keepPictures(messageId, images)
  },
  onUploadSettled: ({ id, result }) => {
    const was = kept.get(id)
    if (was?.kind === 'file') {
      keepAttachment({ ...was, ...(result.file ? { status: 'ready', file: result.file } : { status: 'failed' }) })
    }
  },
  onAgentsPruned: (removed) => {
    const cur = get()
    for (const id of removed) {
      lastCarets.delete(id)
      reads.delete(id)
      for (const a of cur.attachments[id] ?? []) kept.delete(a.id)
    }
    set((s) => {
      const [drafts, dChanged] = dropKeys(s.drafts, removed)
      const [chips, cChanged] = dropKeys(s.chips, removed)
      const [carets, kChanged] = dropKeys(s.carets, removed)
      if (!dChanged && !cChanged && !kChanged) return s
      return {
        ...(dChanged ? { drafts } : {}),
        ...(cChanged ? { chips } : {}),
        ...(kChanged ? { carets } : {}),
      }
    })
  },
})

export const {
  attachmentsOf,
  removeAttachment,
  uploading,
  payloadOf,
  deliver,
  setSendNextAs,
  removeFromQueue,
  suggestFiles,
  rewind,
  fork,
  loadAgentWork,
  stopBackground,
  deleteSubagent,
  cleanupSettledSubagents,
  loadSubTimeline,
  onSessionBind,
} = conv

export const clearAttachments = (key: string): void => conv.clearAttachments(key, 'empty')
export const loadCommands = (agentId: string): void => conv.loadCommands(agentId)
export const watchSubTimeline = (parentId: string, id: string): (() => void) => conv.watchSubTimeline(parentId, id)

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

const chipped = (a: Attachment): boolean => !(a.kind === 'file' && a.context)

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

const agentNamed = (id: string): Agent | undefined => conv.getSession()?.store.getState().agents[id]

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
  conv.patchAttachments(key, (list) => [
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

export async function addFile(key: string, file: { name: string; mime: string; bytes: Uint8Array }): Promise<void> {
  await conv.uploadFileBytes(key, {
    name: file.name,
    mime: file.mime,
    bytes: file.bytes,
    onStart: (id) => insertChips(key, [attachmentChip(id)]),
  })
}

export function conversationsOf(key: string): { id: string; name: string }[] {
  const ids = new Set((get().chips[key] ?? []).flatMap((k) => (k.startsWith('c:') ? [k.slice(2)] : [])))
  return [...ids].flatMap((id) => {
    const a = agentNamed(id)
    return a ? [{ id, name: a.title }] : []
  })
}

function readConversation(id: string): { done: boolean; promise: Promise<void> } {
  const known = reads.get(id)
  if (known) return known
  const read = { done: false, promise: Promise.resolve() }
  read.promise = (conv.getSession()?.loadTimeline(id, { quiet: true }) ?? Promise.resolve())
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
  const state = conv.getSession()?.store.getState()
  if (!state) return text.trimEnd()
  const contexts = conversationsOf(key).map((c) =>
    conversationContext(state.agents[c.id], state.timelines[c.id]?.items ?? []),
  )
  return [text.trimEnd(), ...contexts].filter(Boolean).join('\n\n')
}

export const nextSendBehavior = (): SendBehavior => get().sendNextAs ?? defaultBehavior()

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
  for (const a of list) kept.delete(a.id)
  clearAttachments(key)
  setDraft(key, '', 0)
  conv.sendOrQueue(agent, { text, images, attachments, conversations })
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
  conv.putAttachments(agentId, back)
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

export function pruneAgentChatState(agentId: string): void {
  conv.pruneAgents([agentId])
}

export function bindSession(next: Session | null): void {
  kept.clear()
  reads.clear()
  lastCarets.clear()
  conv.bindSession(next)
}

export async function archiveWithUndo(agentId: string, on?: Session | null): Promise<boolean> {
  const s = on ?? conv.getSession()
  if (!s) return false
  const ok = await s.archiveAgent(agentId)
  if (ok) {
    pruneAgentChatState(agentId)
    notify('Archived', 'info', {
      label: 'Undo',
      run: () =>
        void s.client
          .request('refresh_agent_request', { agentId, restore: true })
          .catch((error: unknown) =>
            notify(`Could not restore the conversation: ${(error as Error).message}`, 'error'),
          ),
    })
  }
  return ok
}
