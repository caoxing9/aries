import type { ServiceClient } from './client'
import { plural, t, tf } from './i18n'
import type { RoleMentionRef } from './mentions'
import { type Provider, providerFamily, str } from './model'
import { messageWords, type Note, type QuotedContext, sentContent } from './text'
import { type Item, itemOf } from './timeline'

type Json = Record<string, unknown>

export interface Trigger {
  kind: 'slash' | 'mention'
  query: string
  from: number
  to: number
}

export function triggerAt(text: string, caret: number): Trigger | null {
  const before = text.slice(0, caret)
  if (before.startsWith('/') && !/\s/.test(before)) {
    return { kind: 'slash', query: before.slice(1), from: 0, to: caret }
  }
  const m = /(^|\s)@([^\s@]*)$/.exec(before)
  if (!m) return null
  const from = caret - m[2].length - 1
  return { kind: 'mention', query: m[2], from, to: caret }
}

export function applyPick(text: string, trigger: Trigger, insert: string): { text: string; caret: number } {
  const put = trigger.kind === 'slash' ? `/${insert} ` : `@${insert} `
  const after = text.slice(trigger.to).replace(/^ /, '')
  return { text: text.slice(0, trigger.from) + put + after, caret: trigger.from + put.length }
}

export interface SlashCommand {
  name: string
  description: string
  hint: string
  skill: boolean
}

export function commandsOf(payload: unknown): SlashCommand[] {
  const list = (payload as Json | null)?.commands
  if (!Array.isArray(list)) return []
  return list
    .map((c): SlashCommand | null => {
      const name = str(c, 'name')
      if (!name) return null
      return {
        name: name.replace(/^\//, ''),
        description: str(c, 'description') ?? '',
        hint: str(c, 'argumentHint') ?? '',
        skill: str(c, 'kind') === 'skill',
      }
    })
    .filter((c): c is SlashCommand => !!c)
}

const HIDDEN = new Set([
  'vim',
  'terminal-setup',
  'ide',
  'exit',
  'quit',
  'theme',
  'statusline',
  'output-style',
  'upgrade',
])

export function filterCommands(list: SlashCommand[], query: string, limit = 50): SlashCommand[] {
  const q = query.toLowerCase()
  const shown = list.filter((c) => !HIDDEN.has(c.name.toLowerCase()))
  const starts = shown.filter((c) => c.name.toLowerCase().startsWith(q))
  const contains = q ? shown.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q)) : []
  return [...starts, ...contains].slice(0, limit)
}

export function commandOf(text: string): string | null {
  const m = /^\/([A-Za-z0-9:_-]+)$/.exec(text.trim())
  return m ? m[1].toLowerCase() : null
}

export interface Suggestion {
  path: string
  directory: boolean
}

export function suggestionsOf(payload: unknown): Suggestion[] {
  const entries = (payload as Json | null)?.entries
  if (Array.isArray(entries) && entries.length) {
    return uniqueBy(
      entries
        .map((e): Suggestion | null => {
          const path = str(e, 'path')
          return path ? { path, directory: str(e, 'kind') === 'directory' } : null
        })
        .filter((e): e is Suggestion => !!e),
      (e) => e.path,
    )
  }
  const dirs = (payload as Json | null)?.directories
  return Array.isArray(dirs)
    ? dirs.filter((d): d is string => typeof d === 'string').map((path) => ({ path, directory: true }))
    : []
}

export function relativeTo(path: string, cwd: string): string {
  const root = cwd.replace(/\/+$/, '')
  if (root && (path === root || path.startsWith(`${root}/`))) return path.slice(root.length + 1) || '.'
  return path
}

export type SendBehavior = 'steer' | 'interrupt' | 'queue'

export interface ImageInput {
  name: string
  mime: string
  data: string
}

export const bracketName = (name: string): string => name.replace(/[[\]\n]/g, ' ').trim()

export function attachmentNames(images: readonly { name?: unknown }[] = [], files: readonly Json[] = []): string[] {
  return [...images.map((image) => image.name), ...files.map((file) => file.fileName)]
    .filter((name): name is string => typeof name === 'string')
    .map(bracketName)
    .filter(Boolean)
}

export const imagesJson = (images: ImageInput[]): Json[] =>
  images.map((i) => ({ data: i.data, mimeType: i.mime, name: bracketName(i.name) }))

export interface Queued {
  id: string
  text: string
  images: ImageInput[]
  attachments: Json[]
  conversations?: { id: string; name: string }[]
  draft?: { body: string; notes: Note[]; quotes: QuotedContext[] }
  roleMentions?: RoleMentionRef[]
  failed?: boolean
}

export function queuedContent(item: Pick<Queued, 'text' | 'conversations' | 'draft'>) {
  const conversations = item.conversations ?? []
  const draft = item.draft ?? {
    body: conversations.length ? messageWords(item.text) : item.text,
    notes: [],
    quotes: [],
  }
  return { ...draft, conversations }
}

export function editableParts<T extends { name: string }>(
  text: string,
  attachments: readonly T[],
  conversations: readonly { id: string; name: string }[],
) {
  const free = [...attachments]
  const references = [...conversations]
  const names = new Set(conversations.map((c) => c.name))
  const labels = new Set(attachments.map((a) => bracketName(a.name)))
  const parts = sentContent(text, names, labels).map<{ text: string } | { conversationId: string } | { attachment: T }>(
    (part) => {
      if ('text' in part) return part
      if ('conversation' in part) {
        const index = references.findIndex((c) => c.name === part.conversation)
        const ref =
          index >= 0 ? references.splice(index, 1)[0] : conversations.find((c) => c.name === part.conversation)
        return ref ? { conversationId: ref.id } : { text: `《${part.conversation}》` }
      }
      const index = free.findIndex((a) => bracketName(a.name) === part.chip)
      return index < 0 ? { text: `[${part.chip}]` } : { attachment: free.splice(index, 1)[0] }
    },
  )
  return { parts, free }
}

export function queueStatus(queue: readonly Queued[], held: boolean, withEsc = false): string {
  if (queue[0]?.failed) return t('Queued · paused — edit, retry, or remove to continue')
  if (held) return t(withEsc ? 'Queued · paused — Esc to edit, send to continue' : 'Queued · paused — send to continue')
  return queue.length > 1
    ? tf('Queued · {}, sent one by one as each turn ends', queue.length)
    : t('Queued · sent when this turn ends')
}

export function uniqueBy<T>(list: T[], key: (item: T) => string): T[] {
  const at = new Map<string, number>()
  const out: T[] = []
  for (const item of list) {
    const k = key(item)
    const i = at.get(k)
    if (i === undefined) {
      at.set(k, out.length)
      out.push(item)
    } else out[i] = item
  }
  return out
}

export function enqueue(list: Queued[] = [], item: Queued, at = list.length): Queued[] {
  return uniqueBy([...list.slice(0, at), item, ...list.slice(at)], (q) => q.id)
}

export function removeQueued(list: Queued[] | undefined, id: string): Queued[] {
  return (list ?? []).filter((q) => q.id !== id)
}

export function takeNext(list: Queued[] | undefined): [Queued | undefined, Queued[]] {
  const [next, ...rest] = list ?? []
  return [next, rest]
}

export async function messagePictures(
  client: Pick<ServiceClient, 'request'>,
  agentId: string,
  messageId: string | undefined,
  text?: string,
): Promise<string[]> {
  const body: Json = { agentId }
  if (messageId) body.messageId = messageId
  if (text) body.text = text
  if (!body.messageId && !body.text) return []
  try {
    const p = await client.request('agent.pictures.request', body)
    const list = Array.isArray(p.pictures) ? (p.pictures as Json[]) : []
    return list.flatMap((x) =>
      typeof x?.data === 'string' && typeof x?.mimeType === 'string' ? [`data:${x.mimeType};base64,${x.data}`] : [],
    )
  } catch {
    return []
  }
}

type Tool = Extract<Item, { kind: 'tool' }>

export const isCut = (tool: Tool): boolean => typeof tool.detail.outputCut === 'number'

const wholes = new WeakMap<Tool['detail'], Promise<Tool>>()

export function wholeTool(client: Pick<ServiceClient, 'request'>, agentId: string, tool: Tool): Promise<Tool> {
  if (!isCut(tool)) return Promise.resolve(tool)
  const known = wholes.get(tool.detail)
  if (known) return known
  const asked = client.request('agent.tool_call.get.request', { agentId, callId: tool.callId }).then((p) => {
    const item = itemOf(p.item)
    if (item?.kind !== 'tool') throw new Error('No such call')
    return item
  })
  wholes.set(tool.detail, asked)
  asked.catch(() => wholes.delete(tool.detail))
  return asked
}

export function withoutMark(tool: Tool): Tool {
  if (!isCut(tool)) return tool
  const { outputCut: _cut, ...detail } = tool.detail
  return { ...tool, detail }
}

export function textToSend(text: string, images: ImageInput[]): string {
  const t = text.trim()
  if (t || images.length === 0) return t
  return images.map((i) => `[${bracketName(i.name)}]`).join(' ')
}

export { onlyPictureNames, sentSegments } from './text'

export const isImageName = (name: string): boolean => /\.(png|jpe?g|gif|webp|heic|heif|bmp|tiff|avif)$/i.test(name)

export function sentParts(
  text: string,
  referred: ReadonlySet<string>,
  images: readonly string[] = [],
  files: readonly string[] = [],
) {
  const pictures = new Set(images.map(bracketName))
  const labels = new Set([...pictures, ...files.map(bracketName)])
  return sentContent(text, referred, labels).map((part) => {
    if (!('chip' in part)) return part
    const image = labels.has(part.chip) ? pictures.has(part.chip) : isImageName(part.chip)
    return { chip: part.chip, image }
  })
}

export const FILE_BEGIN = 0x10
export const FILE_CHUNK = 0x11
export const FILE_END = 0x12
const CHUNK_BYTES = 128 * 1024
export const UPLOAD_LIMIT = 64 * 1024 * 1024

const utf8Encoder = new TextEncoder()

export function fileFrames(
  requestId: string,
  name: string,
  mime: string,
  modifiedAt: string,
  bytes: Uint8Array,
): Uint8Array<ArrayBuffer>[] {
  const id = utf8Encoder.encode(requestId)
  const head = (op: number, extra: number): Uint8Array<ArrayBuffer> => {
    const f = new Uint8Array(2 + id.length + extra)
    f[0] = op
    f[1] = id.length
    f.set(id, 2)
    return f
  }
  const meta = utf8Encoder.encode(
    JSON.stringify({ mime, size: bytes.length, encoding: 'binary', modifiedAt, fileName: name }),
  )
  const begin = head(FILE_BEGIN, 2 + meta.length)
  const at = 2 + id.length
  begin[at] = (meta.length >> 8) & 0xff
  begin[at + 1] = meta.length & 0xff
  begin.set(meta, at + 2)
  const frames = [begin]
  for (let i = 0; i < bytes.length; i += CHUNK_BYTES) {
    const chunk = bytes.subarray(i, Math.min(i + CHUNK_BYTES, bytes.length))
    const f = head(FILE_CHUNK, chunk.length)
    f.set(chunk, 2 + id.length)
    frames.push(f)
  }
  frames.push(head(FILE_END, 0))
  return frames
}

function utf8ByteLength(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0
  if (cp <= 0x7f) return 1
  if (cp <= 0x7ff) return 2
  if (cp <= 0xffff) return 3
  return 4
}

export function uploadName(name: string): string {
  const base = name.split(/[\\/]/).pop()?.trim() || 'file'
  const chars = Array.from(base)
  let totalBytes = 0
  for (const ch of chars) totalBytes += utf8ByteLength(ch)
  if (totalBytes <= 200) return base
  let head = ''
  let headBytes = 0
  for (const ch of chars) {
    const b = utf8ByteLength(ch)
    if (headBytes + b > 160) break
    head += ch
    headBytes += b
  }
  let tail = ''
  let tailBytes = 0
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i]
    const b = utf8ByteLength(ch)
    if (tailBytes + b > 32) break
    tail = ch + tail
    tailBytes += b
  }
  return `${head}…${tail}`
}

export function readableName(name: string, kind: 'image' | 'file', taken: readonly string[]): string {
  const base = uploadName(name)
  const dot = base.lastIndexOf('.')
  const hasExt = dot >= 0 && /^[A-Za-z0-9]{1,5}$/.test(base.slice(dot + 1))
  const stem = hasExt ? base.slice(0, dot) : base
  const bare = stem.replace(/[-_\s]/g, '')
  const opaque = bare === '' || bare.toLowerCase() === 'image' || (bare.length >= 16 && /^[0-9a-f]+$/i.test(bare))
  if (!opaque && name.trim()) return base
  const ext = hasExt ? `.${base.slice(dot + 1).toLowerCase()}` : ''
  const word = kind === 'image' ? t('Image') : t('File')
  for (let n = 1; ; n += 1) {
    const candidate = `${word} ${n}${ext}`
    if (!taken.includes(candidate)) return candidate
  }
}

export const isImageMime = (mime: string): boolean => /^image\/(png|jpe?g|gif|webp)$/.test(mime)

export function fileSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} kB`
  return `${(bytes / 1_000_000).toFixed(1)} MB`
}

export type RewindMode = 'conversation' | 'files' | 'both'

export function rewindModes(provider: string, providers?: readonly Provider[]): RewindMode[] {
  const caps = providers?.find((p) => p.id === provider)?.capabilities
  if (caps && (caps.canRewindConversation !== undefined || caps.canRewindFiles !== undefined)) {
    const conv = caps.canRewindConversation === true
    const files = caps.canRewindFiles === true
    return [
      ...(conv ? (['conversation'] as const) : []),
      ...(files ? (['files'] as const) : []),
      ...(conv && files ? (['both'] as const) : []),
    ]
  }
  const family = (providers ? providerFamily(provider, providers) : provider).toLowerCase()
  if (family.startsWith('claude')) return ['conversation', 'files', 'both']
  if (family.startsWith('codex')) return ['conversation']
  return []
}

export interface Subagent {
  id: string
  parentId: string
  title: string
  subtitle: string
  status: string
  stopToken?: string
  model?: string
  swarm?: boolean
  swarmTitle?: string
}

export function subagentOf(v: unknown): Subagent | null {
  const id = str(v, 'id')
  if (!id) return null
  const title = str(v, 'title') || str(v, 'description') || 'Sub-agent'
  const subtitle = str(v, 'subtitle') || str(v, 'description') || ''
  const model = str(v, 'model')?.trim() || undefined
  const swarm =
    (v as Json | null)?.swarm === true || (title.startsWith('@') && subtitle.toLowerCase().startsWith('swarm'))
  const swarmTitle = str(v, 'swarmTitle')?.trim() || undefined
  return {
    id,
    parentId: str(v, 'parentAgentId') ?? '',
    title,
    subtitle,
    status: str(v, 'status') ?? '',
    stopToken: str(v, 'stopToken'),
    ...(model ? { model } : {}),
    ...(swarm ? { swarm: true } : {}),
    ...(swarmTitle ? { swarmTitle } : {}),
  }
}

export function upsertSubagent(list: Subagent[] | undefined, sub: Subagent): Subagent[] {
  const out = (list ?? []).slice()
  const i = out.findIndex((s) => s.id === sub.id)
  if (i >= 0) out[i] = { ...out[i], ...sub }
  else out.push(sub)
  return out
}

export function removeSubagents(list: Subagent[] | undefined, ids: readonly string[]): Subagent[] {
  if (!list?.length || !ids.length) return list ?? []
  const gone = new Set(ids)
  return list.filter((s) => !gone.has(s.id))
}

export function sortSubagents(list: Subagent[]): Subagent[] {
  return list
    .map((s, i) => [s, i] as const)
    .sort((a, b) => Number(b[0].status === 'running') - Number(a[0].status === 'running') || a[1] - b[1])
    .map(([s]) => s)
}

export interface SubTimeline {
  items: Item[]
  loading: boolean
  error?: string
}

export const subTimelineKey = (parentId: string, id: string): string => `${parentId}:${id}`

export function capRecord<T>(record: Record<string, T>, max: number, keepKey?: string): Record<string, T> {
  const keys = Object.keys(record)
  if (keys.length <= max) return record
  let excess = keys.length - max
  let next: Record<string, T> | null = null
  for (const k of keys) {
    if (excess <= 0) break
    if (keepKey !== undefined && k === keepKey) continue
    if (!next) next = { ...record }
    delete next[k]
    excess -= 1
  }
  return next ?? record
}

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

export interface BackgroundItem {
  id: string
  kind: string
  label: string
  command?: string
  stopToken?: string
}

export interface WorkPiece {
  id: string
  kind: 'command' | 'schedule' | 'subagent'
  label: string
  command?: string
  detail?: string
  stopToken?: string
}

export function backgroundWork(
  background: BackgroundItem[],
  subagents: Subagent[],
): { pieces: WorkPiece[]; title: string } | null {
  const pieces: WorkPiece[] = [
    ...background.map((b): WorkPiece => ({
      id: b.id,
      kind: b.kind === 'schedule' ? 'schedule' : 'command',
      label: b.label || b.command || '',
      command: b.command,
      stopToken: b.stopToken,
    })),
    ...subagents
      .filter((s) => s.status === 'running')
      .map((s): WorkPiece => ({
        id: s.id,
        kind: 'subagent',
        label: s.title,
        detail: s.subtitle && s.subtitle !== s.title ? s.subtitle : undefined,
        stopToken: s.stopToken,
      })),
  ]
  if (!pieces.length) return null
  const [only] = pieces
  if (pieces.length === 1 && only) {
    if (only.kind === 'schedule') {
      const title = only.label ? tf('Scheduled · {}', only.label) : t('Scheduled task')
      return { pieces, title }
    }
    const title = only.label
      ? tf('Running · {}', only.label)
      : t(only.kind === 'command' ? 'Running a command' : 'Running a sub-agent')
    return { pieces, title }
  }
  const commands = pieces.filter((p) => p.kind === 'command').length
  const schedules = pieces.filter((p) => p.kind === 'schedule').length
  const subs = pieces.filter((p) => p.kind === 'subagent').length
  const counted = [
    ...(commands ? [plural(commands, '1 command', '{} commands')] : []),
    ...(schedules ? [plural(schedules, '1 schedule', '{} schedules')] : []),
    ...(subs ? [plural(subs, '1 sub-agent', '{} sub-agents')] : []),
  ]
  return { pieces, title: tf('Running {}', counted.join(t(' and '))) }
}

export function backgroundOf(payload: unknown): BackgroundItem[] {
  const items = (payload as Json | null)?.items
  if (!Array.isArray(items)) return []
  return uniqueBy(
    items
      .map((i): BackgroundItem | null => {
        const id = str(i, 'id')
        if (!id) return null
        const canStop = (i as Json).canStop !== false
        return {
          id,
          kind: str(i, 'kind') ?? '',
          label: str(i, 'description')?.trim() ?? '',
          command: str(i, 'command')?.trim() || undefined,
          stopToken: canStop ? str(i, 'stopToken') : undefined,
        }
      })
      .filter((i): i is BackgroundItem => !!i),
    (i) => i.id,
  )
}

export const FIND_EVENT = 'aries:find'

export function matchOffsets(text: string, query: string): number[] {
  const q = query.toLowerCase()
  if (!q) return []
  const t = text.toLowerCase()
  const out: number[] = []
  for (let i = t.indexOf(q); i >= 0; i = t.indexOf(q, i + q.length)) out.push(i)
  return out
}

export function cycle(index: number, count: number, step: 1 | -1): number {
  if (count === 0) return 0
  return (((index + step) % count) + count) % count
}
