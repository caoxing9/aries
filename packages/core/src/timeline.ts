// An agent's conversation, row by row, and how live events join it.

type Json = Record<string, unknown>

export interface TodoLine {
  done: boolean
  text: string
  /** Its wording while it is the one under way ("Running the tests"). */
  doing?: string
}

export type Item =
  /** `images`: the names of the pictures it was sent with; their bytes are asked for (`messagePictures`). */
  | { kind: 'user'; text: string; messageId?: string; at?: string; images?: string[]; source?: string }
  | { kind: 'assistant'; text: string; at?: string }
  | { kind: 'reasoning'; text: string }
  | {
      kind: 'tool'
      callId: string
      name: string
      /** The detail's type: `shell`, `read`, `edit`, `write`, `search`, `fetch`, `sub_agent`, … */
      detailType: string
      /** `running` | `completed` | `failed` | … */
      status: string
      summary: string
      detail: Json
      error?: string
      at?: string
    }
  | { kind: 'todo'; lines: TodoLine[]; live: boolean }
  | { kind: 'error'; message: string }
  | { kind: 'notice'; message: string }
  | { kind: 'retry'; attempt: number; max: number; status?: number; error: string; delayMs: number }
  | {
      kind: 'handoff'
      fromProvider: string
      fromModel?: string
      toProvider: string
      toModel?: string
      summary?: string
      at?: string
    }

export const COMPACTING = 'Compacting context…'
export const COMPACTED = 'Context compacted'

const str = (v: unknown, key: string): string | undefined => {
  const x = (v as Json | null)?.[key]
  return typeof x === 'string' ? x : undefined
}

/** `API retry 3/10 · 529 overloaded_error · 12000 ms` (status `-` when none). */
function retryOf(message: string): Item | null {
  const m = /^API retry (\d+)\/(\d+) · (\S+)(?: (.*?))? · (\d+) ms$/.exec(message)
  if (!m) return null
  const status = Number(m[3])
  return {
    kind: 'retry',
    attempt: Number(m[1]),
    max: Number(m[2]),
    status: Number.isFinite(status) ? status : undefined,
    error: m[4] ?? '',
    delayMs: Number(m[5]),
  }
}

/** The session Claude Code names when it refuses to resume one running in the background. */
function runningElsewhere(message: string): string | null {
  if (!message.trimStart().startsWith('[System Error]')) return null
  const after = message.split('That session is running in the background (')[1]
  const session = after?.split(')')[0]?.trim()
  return session && session.length <= 64 && /^[A-Za-z0-9-]+$/.test(session) ? session : null
}

export function summarizeTool(detail: Json): string {
  const field = (k: string) => str(detail, k)
  switch (str(detail, 'type')) {
    case 'shell':
      return field('command') ?? ''
    case 'read':
    case 'edit':
    case 'write':
      return field('filePath') ?? ''
    case 'search':
      return field('query') ?? ''
    case 'fetch':
      return field('url') ?? ''
    case 'sub_agent':
      return field('description') ?? field('title') ?? ''
    case 'workflow':
      return field('description') ?? field('scriptPath') ?? ''
    case 'plain_text':
      return field('text') ?? ''
    default:
      return ''
  }
}

/** A timeline item from the wire; `null` for kinds this client does not show. */
export function itemOf(v: unknown): Item | null {
  if (!v || typeof v !== 'object') return null
  const text = str(v, 'text') ?? ''
  switch (str(v, 'type')) {
    case 'user_message': {
      const raw = (v as { images?: unknown }).images
      const images = Array.isArray(raw) ? raw.filter((n): n is string => typeof n === 'string') : []
      const source = str(v, 'source')
      return {
        kind: 'user',
        text,
        messageId: str(v, 'messageId'),
        at: str(v, 'at'),
        ...(images.length ? { images } : {}),
        ...(source ? { source } : {}),
      }
    }
    case 'assistant_message': {
      const session = runningElsewhere(text)
      if (session)
        return {
          kind: 'error',
          message: `This conversation is open somewhere else: a Claude Code session in a terminal or in the background (${session}). Close it there first to go on here: claude stop ${session}`,
        }
      return { kind: 'assistant', text, at: str(v, 'at') }
    }
    case 'reasoning':
      return { kind: 'reasoning', text }
    case 'tool_call': {
      const detail = ((v as Json).detail as Json | undefined) ?? {}
      const error = (v as Json).error
      const at = str(v, 'at')
      return {
        kind: 'tool',
        callId: str(v, 'callId') ?? '',
        name: str(v, 'name') ?? '',
        detailType: str(detail, 'type') ?? '',
        status: str(v, 'status') ?? '',
        summary: summarizeTool(detail),
        detail,
        error:
          error === undefined || error === null
            ? undefined
            : typeof error === 'string'
              ? error
              : (str(error, 'message') ?? JSON.stringify(error)),
        ...(at ? { at } : {}),
      }
    }
    case 'todo': {
      const items = (v as Json).items
      return {
        kind: 'todo',
        live: (v as Json).tasks === true,
        lines: (Array.isArray(items) ? items : []).map((t) => {
          const status = str(t, 'status')
          const done = (t as Json).completed === true || status === 'completed'
          const lineText = str(t, 'text') ?? ''
          const doing = status === 'in_progress' && !done ? str(t, 'activeForm')?.trim() || lineText : undefined
          return { done, text: lineText, doing }
        }),
      }
    }
    case 'error':
      return { kind: 'error', message: str(v, 'message') ?? '' }
    case 'notification': {
      const message = str(v, 'message') ?? ''
      return retryOf(message) ?? { kind: 'notice', message }
    }
    case 'compaction':
      return { kind: 'notice', message: str(v, 'status') === 'loading' ? COMPACTING : COMPACTED }
    case 'handoff': {
      const toProvider = str(v, 'toProvider') ?? ''
      if (!toProvider) return null
      return {
        kind: 'handoff',
        fromProvider: str(v, 'fromProvider') ?? '',
        fromModel: str(v, 'fromModel'),
        toProvider,
        toModel: str(v, 'toModel'),
        summary: str(v, 'summary'),
        at: str(v, 'at'),
      }
    }
    default:
      return null
  }
}

/**
 * The rows before the message sent as `messageId`: what a rewind of the
 * conversation to before it leaves. Shown at once, so the message is gone
 * from the screen before the record is fetched again (and is not taken then
 * for one sent from here that the record does not have yet). The rows as
 * they are when it is not among them.
 */
export function cutBefore(items: Item[], messageId: string): Item[] {
  const at = items.findIndex((i) => i.kind === 'user' && i.messageId === messageId)
  return at < 0 ? items : items.slice(0, at)
}

/**
 * Joins a live item onto the rows, as the service's own client does:
 * assistant and reasoning text come as deltas appended to the row being
 * written; a tool call replaces its earlier state by `callId`; a user
 * message already shown (sent from here) is not added twice. Returns a new
 * array; the rows it does not touch are the same objects.
 */
export function applyLive(items: Item[], incoming: Item): Item[] {
  const last = items[items.length - 1]
  const out = items.slice()
  switch (incoming.kind) {
    case 'assistant':
      if (last?.kind === 'assistant') {
        out[out.length - 1] = { ...last, text: last.text + incoming.text, at: incoming.at ?? last.at }
      } else if (incoming.text.trim()) {
        out.push(incoming)
      } else {
        return items
      }
      return out
    case 'reasoning':
      if (last?.kind === 'reasoning') out[out.length - 1] = { ...last, text: last.text + incoming.text }
      else out.push(incoming)
      return out
    case 'tool': {
      if (!incoming.callId) break
      for (let i = out.length - 1; i >= 0; i--) {
        const row = out[i]
        if (row.kind === 'tool' && row.callId === incoming.callId) {
          out[i] = incoming
          return out
        }
      }
      out.push(incoming)
      return out
    }
    case 'user': {
      const duplicate = out
        .slice(-4)
        .some(
          (row) =>
            row.kind === 'user' &&
            ((incoming.messageId !== undefined && row.messageId === incoming.messageId) ||
              (row.messageId === undefined && row.text === incoming.text)),
        )
      if (duplicate) return items
      out.push(incoming)
      return out
    }
    case 'todo': {
      for (let i = out.length - 1; i >= 0; i--) {
        const row = out[i]
        if (row.kind === 'user') break
        if (row.kind === 'todo') {
          out[i] = incoming
          return out
        }
      }
      out.push(incoming)
      return out
    }
    case 'retry':
      if (last?.kind === 'retry') out.pop()
      out.push(incoming)
      return out
    case 'notice': {
      if (incoming.message !== COMPACTING && incoming.message !== COMPACTED) break
      let underWay = -1
      for (let i = out.length - 1; i >= 0; i--) {
        const row = out[i]
        if (row.kind === 'notice' && row.message === COMPACTING) {
          underWay = i
          break
        }
      }
      if (underWay >= 0) {
        if (incoming.message === COMPACTED) out[underWay] = incoming
        return out
      }
      out.push(incoming)
      return out
    }
  }
  out.push(incoming)
  return out
}

// Joins a live item at its place in the stream (the event's `epoch` and `seq`). `null` when the rows already
// hold it: the service sends a page ahead of the events still queued for this client, so a page loaded
// mid-turn is followed by deltas it already has, and joining them again would show their text twice.
export function joinLive(
  rows: { items: Item[]; endCursor?: Cursor },
  item: Item,
  event: Json,
): { items: Item[]; endCursor?: Cursor } | null {
  const epoch = str(event, 'epoch')
  const at = epoch && typeof event.seq === 'number' ? { epoch, seq: event.seq } : undefined
  if (at && rows.endCursor?.epoch === at.epoch && at.seq <= rows.endCursor.seq) return null
  return { items: applyLive(rows.items, item), endCursor: at ?? rows.endCursor }
}

/** A page of the service's rows, each compaction and turn's task list as its one row. */
export function settled(rows: Item[]): Item[] {
  let items: Item[] = []
  for (const row of rows) {
    if ((row.kind === 'notice' && (row.message === COMPACTING || row.message === COMPACTED)) || row.kind === 'todo') {
      items = applyLive(items, row)
    } else {
      items.push(row)
    }
  }
  return items
}

export interface Cursor {
  epoch: string
  seq: number
}

export interface TimelinePage {
  items: Item[]
  startCursor?: Cursor
  endCursor?: Cursor
  hasOlder: boolean
}

/** A `fetch_agent_timeline_response`'s rows and where they begin and end. */
export function pageOf(payload: Json): TimelinePage {
  const entries = Array.isArray(payload.entries) ? (payload.entries as Json[]) : []
  const epoch = str(payload, 'epoch')
  const first = entries[0]
  const last = entries[entries.length - 1]
  const seqOf = (e: Json | undefined, key: 'seqStart' | 'seqEnd') =>
    typeof e?.[key] === 'number' ? (e[key] as number) : typeof e?.seq === 'number' ? (e.seq as number) : undefined
  const start = seqOf(first, 'seqStart')
  const end = seqOf(last, 'seqEnd')
  return {
    items: settled(entries.map((e) => itemOf(e.item ?? e)).filter((i): i is Item => !!i)),
    startCursor: epoch && start !== undefined ? { epoch, seq: start } : undefined,
    endCursor: epoch && end !== undefined ? { epoch, seq: end } : undefined,
    hasOlder: payload.hasOlder === true,
  }
}
