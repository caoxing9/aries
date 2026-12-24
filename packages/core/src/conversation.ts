// The conversation area's pure logic: what a `/` or `@` at the caret asks
// for and what choosing a suggestion leaves in the text, a queue's moves,
// the frames an upload is sent in, and the records read from the service
// for sub-agents and background work. Kept free of React and the store so
// it can be tested on its own.

import type { ServiceClient } from './client'
import { plural, t, tf } from './i18n'
import { type Item, itemOf } from './timeline'

type Json = Record<string, unknown>

const str = (v: unknown, key: string): string | undefined => {
  const x = (v as Json | null)?.[key]
  return typeof x === 'string' ? x : undefined
}

// ---------------------------------------------------------------------------
// Suggestions: slash commands and @ mentions

export interface Trigger {
  kind: 'slash' | 'mention'
  /** What is typed after the `/` or `@`. */
  query: string
  /** Where the `/` or `@` is, and where the query ends (the caret). */
  from: number
  to: number
}

/**
 * What the text before the caret asks for, as the composer reads it:
 * a `/command` the message starts with (no space in it yet), or the
 * `@query` the caret ends (an `@` at the start or after white space).
 */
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

/**
 * The text with the trigger replaced by what was chosen, a space after it,
 * and where the caret goes. A command replaces what was typed; a path
 * becomes `@path` in place of its query.
 */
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

/** The commands with no place here (Aries's own window does what they do). */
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

/** The commands that start with the query, then those that contain it; at most `limit`. */
export function filterCommands(list: SlashCommand[], query: string, limit = 50): SlashCommand[] {
  const q = query.toLowerCase()
  const shown = list.filter((c) => !HIDDEN.has(c.name.toLowerCase()))
  const starts = shown.filter((c) => c.name.toLowerCase().startsWith(q))
  const contains = q ? shown.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q)) : []
  return [...starts, ...contains].slice(0, limit)
}

/** The command a message is when it is one alone: `/name` and nothing else. */
export function commandOf(text: string): string | null {
  const m = /^\/([A-Za-z0-9:_-]+)$/.exec(text.trim())
  return m ? m[1].toLowerCase() : null
}

export interface Suggestion {
  path: string
  directory: boolean
}

/** A `directory_suggestions_response`'s entries (`directories` from an older service). */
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

/** A path as the project sees it: relative to its folder when inside it. */
export function relativeTo(path: string, cwd: string): string {
  const root = cwd.replace(/\/+$/, '')
  if (root && (path === root || path.startsWith(`${root}/`))) return path.slice(root.length + 1) || '.'
  return path
}

// ---------------------------------------------------------------------------
// The queue: messages waiting for the turn to end

export interface ImageInput {
  /** The name it is sent under (`image.png`). */
  name: string
  mime: string
  /** Base64, no `data:` prefix. */
  data: string
}

export interface Queued {
  id: string
  text: string
  images: ImageInput[]
  /** Files already on the host (`file.upload.response`'s `file`). */
  attachments: Json[]
  /** The other conversations its words name (`《name》`), whose own words follow them in `text`. */
  conversations?: { id: string; name: string }[]
}

/**
 * A list with one entry per key, in the order each first came, the last
 * word on each kept: what is rendered keyed by id must not hold one twice
 * (a record listed twice by the service, a message queued twice).
 */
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

/** The queue with `item` at its end; one already queued (by id) stays where it is. */
export function enqueue(list: Queued[] | undefined, item: Queued): Queued[] {
  return uniqueBy([...(list ?? []), item], (q) => q.id)
}

export function removeQueued(list: Queued[] | undefined, id: string): Queued[] {
  return (list ?? []).filter((q) => q.id !== id)
}

/** The next to send and what is left after it. */
export function takeNext(list: Queued[] | undefined): [Queued | undefined, Queued[]] {
  const [next, ...rest] = list ?? []
  return [next, rest]
}

/** Moves a queued message one place earlier (it goes sooner). */
export function moveEarlier(list: Queued[] | undefined, id: string): Queued[] {
  const out = (list ?? []).slice()
  const i = out.findIndex((q) => q.id === id)
  if (i > 0) [out[i - 1], out[i]] = [out[i], out[i - 1]]
  return out
}

/**
 * A message's pictures, as `data:` URLs (`agent.pictures.request`): kept by
 * the service when it was sent, else read from the agent's own record of
 * it. None from a service that does not keep them.
 */
export async function messagePictures(
  client: Pick<ServiceClient, 'request'>,
  agentId: string,
  messageId: string,
): Promise<string[]> {
  try {
    const p = await client.request('agent.pictures.request', { agentId, messageId })
    const list = Array.isArray(p.pictures) ? (p.pictures as Json[]) : []
    return list.flatMap((x) =>
      typeof x?.data === 'string' && typeof x?.mimeType === 'string' ? [`data:${x.mimeType};base64,${x.data}`] : [],
    )
  } catch {
    return []
  }
}

type Tool = Extract<Item, { kind: 'tool' }>

/** Whether a call's output came cut (`brief` pages): the whole of it is asked for when it is opened. */
export const isCut = (tool: Tool): boolean => typeof tool.detail.outputCut === 'number'

const wholes = new WeakMap<Tool['detail'], Promise<Tool>>()

/** A call with the whole of its output (`agent.tool_call.get.request`), asked for once. */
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

/** A call as it is shown until the whole of it is here: its output's two ends, without the mark that says so. */
export function withoutMark(tool: Tool): Tool {
  if (!isCut(tool)) return tool
  const { outputCut: _cut, ...detail } = tool.detail
  return { ...tool, detail }
}

/**
 * The text a message is sent with. The service wants some: one of
 * pictures alone names them (`[image.png]`), which the agent reads as
 * where they stand.
 */
export function textToSend(text: string, images: ImageInput[]): string {
  const t = text.trim()
  if (t || images.length === 0) return t
  return images.map((i) => `[${i.name}]`).join(' ')
}

/** Whether a sent text is only the names of its pictures (its bubble then shows them alone). */
export function onlyPictureNames(text: string, names: string[]): boolean {
  return names.length > 0 && text.trim() === names.map((n) => `[${n}]`).join(' ')
}

/** The pictures' and files' names in a sent message, `[name.png]`, where their chips stood (as the Mac's timeline reads them). */
export function sentSegments(text: string): ({ text: string } | { chip: string })[] {
  const out: ({ text: string } | { chip: string })[] = []
  const re = /\[([^[\]\n]{1,160})\]/g
  let at = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const name = m[1]
    if (!/\.[A-Za-z0-9]{1,8}$/.test(name) || name.trim() !== name) continue
    if (m.index > at) out.push({ text: text.slice(at, m.index) })
    out.push({ chip: name })
    at = m.index + m[0].length
  }
  if (at < text.length) out.push({ text: text.slice(at) })
  return out
}

/** Whether a chip's name is a picture's. */
export const isImageName = (name: string): boolean => /\.(png|jpe?g|gif|webp|heic|heif|bmp|tiff|avif)$/i.test(name)

// ---------------------------------------------------------------------------
// Uploads: `file.upload.request`, then binary frames under its request id

export const FILE_BEGIN = 0x10
export const FILE_CHUNK = 0x11
export const FILE_END = 0x12
const CHUNK_BYTES = 128 * 1024
/** What the service takes at most. */
export const UPLOAD_LIMIT = 64 * 1024 * 1024

/**
 * The frames of a file: begin (`[op][idLen][id][metaLen u16][meta]`), its
 * bytes in chunks of 128 KiB, end.
 */
export function fileFrames(
  requestId: string,
  name: string,
  mime: string,
  modifiedAt: string,
  bytes: Uint8Array,
): Uint8Array<ArrayBuffer>[] {
  const id = new TextEncoder().encode(requestId)
  const head = (op: number, extra: number): Uint8Array<ArrayBuffer> => {
    const f = new Uint8Array(2 + id.length + extra)
    f[0] = op
    f[1] = id.length
    f.set(id, 2)
    return f
  }
  const meta = new TextEncoder().encode(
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

/** A file's name as the service takes it: no folders, at most 200 UTF-8 bytes without splitting surrogate pairs. */
export function uploadName(name: string): string {
  const base = name.split(/[\\/]/).pop()?.trim() || 'file'
  const chars = Array.from(base)
  let totalBytes = 0
  for (const ch of chars) totalBytes += utf8ByteLength(ch)
  if (totalBytes <= 200) return base
  // Keep up to 160 bytes from the start + `…` (3 bytes) + up to 32 bytes from the end (<= 195 bytes <= 200).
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

/**
 * A name a person can read for an attachment. A file copied out of WeChat, a
 * browser or a screenshot tool is often named by its hash or a UUID
 * (`919e2e60b981c4….png`), and a pasted picture by no more than `image.png`:
 * those become "Image 1.png" ("File 1.pdf" for any other file), numbered past
 * the names already `taken`. A name of its own is kept.
 */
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

/** `1.5 kB`, `2.3 MB`, as the Finder says it. */
export function fileSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} kB`
  return `${(bytes / 1_000_000).toFixed(1)} MB`
}

// ---------------------------------------------------------------------------
// Rewind

export type RewindMode = 'conversation' | 'files' | 'both'

/**
 * What a provider can go back in: Claude Code keeps checkpoints of files
 * and of the conversation, Codex of the conversation alone, the others of
 * neither (the service says so when asked).
 */
export function rewindModes(provider: string): RewindMode[] {
  const p = provider.toLowerCase()
  if (p.startsWith('claude')) return ['conversation', 'files', 'both']
  if (p.startsWith('codex')) return ['conversation']
  return []
}

// ---------------------------------------------------------------------------
// Sub-agents and background work

export interface Subagent {
  id: string
  parentId: string
  title: string
  subtitle: string
  /** `running` | `completed` | `failed` | `canceled` */
  status: string
  /** What stops one running in the background. */
  stopToken?: string
  /** Optional model executed by this sub-agent / Swarm worker when different from parent. */
  model?: string
  /** True when this worker belongs to an Antigravity Swarm. */
  swarm?: boolean
  /** Optional title set via `swarm title`. */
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

/** Upserts one into the list, keeping its place. */
export function upsertSubagent(list: Subagent[] | undefined, sub: Subagent): Subagent[] {
  const out = (list ?? []).slice()
  const i = out.findIndex((s) => s.id === sub.id)
  if (i >= 0) out[i] = { ...out[i], ...sub }
  else out.push(sub)
  return out
}

/** Running ones first, then in the order they started. */
export function sortSubagents(list: Subagent[]): Subagent[] {
  return list
    .map((s, i) => [s, i] as const)
    .sort((a, b) => Number(b[0].status === 'running') - Number(a[0].status === 'running') || a[1] - b[1])
    .map(([s]) => s)
}

export interface BackgroundItem {
  id: string
  kind: string
  /** What it is for, as the agent said (empty when it did not). */
  label: string
  /** The shell command, for a command in the background. */
  command?: string
  stopToken?: string
}

/** A piece of the agent's work outside its turn: a command, a schedule, or a sub-agent at work. */
export interface WorkPiece {
  id: string
  kind: 'command' | 'schedule' | 'subagent'
  /** What it is for: the agent's words for it, else its command, else empty. */
  label: string
  /** The command, when it runs one (shown as code). */
  command?: string
  /** For a sub-agent: what it is (its type). */
  detail?: string
  /** What stops it, if it can be stopped. */
  stopToken?: string
}

/**
 * What the agent has going outside its turn, as T3 Code says it in one line
 * at the conversation's end: its background commands, schedules, and sub-agents
 * still at work, commands first, and the line's words in the app's
 * language: one piece is named ("Running · npm run dev" / "Scheduled · Check CI"),
 * several are counted ("Running 2 commands and 1 sub-agent"). `null` when there is
 * nothing.
 */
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

// ---------------------------------------------------------------------------
// Find in chat

/** Asks the open conversation to show its find bar (it owns it). */
export const FIND_EVENT = 'aries:find'

/** Where `query` (any case) occurs in `text`: start offsets. */
export function matchOffsets(text: string, query: string): number[] {
  const q = query.toLowerCase()
  if (!q) return []
  const t = text.toLowerCase()
  const out: number[] = []
  for (let i = t.indexOf(q); i >= 0; i = t.indexOf(q, i + q.length)) out.push(i)
  return out
}

/** The next index round the ring of `count`, forwards or back. */
export function cycle(index: number, count: number, step: 1 | -1): number {
  if (count === 0) return 0
  return (((index + step) % count) + count) % count
}

/** A prompt as one short line, for the outline. */
export function oneLine(text: string, max = 90): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}
