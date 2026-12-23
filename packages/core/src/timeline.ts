// An agent's conversation, row by row, and how live events join it.

import { computerApp, computerTool } from './computer'

type Json = Record<string, unknown>

export interface TodoLine {
  done: boolean
  text: string
  /** Its wording while it is the one under way ("Running the tests"). */
  doing?: string
}

/** Whether a task list has items and every item is completed. */
export function isTodoComplete(lines: TodoLine[]): boolean {
  return lines.length > 0 && lines.every((l) => l.done)
}

/**
 * The conversation's single active (incomplete) task list: the latest `todo` item
 * when it still has unfinished entries, else `null`. All underlying providers
 * maintain a single session-scoped checklist, so this projection is authoritative
 * across turns, interruptions, and continuations.
 */
export function activeTodos(items: Item[] | undefined): TodoLine[] | null {
  if (!items) return null
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'todo') {
      return it.lines.length > 0 && !isTodoComplete(it.lines) ? it.lines : null
    }
  }
  return null
}

function todoSignature(lines: TodoLine[]): string {
  return lines.map((l) => l.text.trim()).join('\0')
}

/**
 * Indices of `todo` items that should render inline in the timeline:
 * - Completed checklists render once as settled milestone cards (deduplicating
 *   consecutive identical completed snapshots across turns).
 * - Incomplete checklists never render inline when `docked` is true (the single
 *   active checklist lives pinned above the composer); in undocked views (e.g.
 *   read-only sub-agent logs), only the latest incomplete checklist renders.
 */
export function visibleInlineTodos(items: Item[], docked: boolean): Set<number> {
  const visible = new Set<number>()
  let lastTodoIdx = -1
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === 'todo') {
      lastTodoIdx = i
      break
    }
  }
  let lastCompletedSig: string | null = null
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (it.kind !== 'todo' || it.lines.length === 0) continue
    if (isTodoComplete(it.lines)) {
      const sig = todoSignature(it.lines)
      if (sig !== lastCompletedSig) {
        visible.add(i)
        lastCompletedSig = sig
      }
    } else if (!docked && i === lastTodoIdx) {
      visible.add(i)
    }
  }
  return visible
}

export interface OrchestrationDeliveryWorker {
  workerId: string
  label: string
  provider: string
  model?: string
  role?: string
  status: 'completed' | 'interrupted' | 'failed' | 'canceled' | string
  group?: string
  isolation?: string
  diffStat?: { additions: number; deletions: number; files: string[] }
  error?: string
  execution?: { phase?: string; reason?: string; detail?: string }
  workerState?: {
    phase?: string
    interruption?: { code?: string; message?: string }
    deliverable?: {
      kind?: string
      owner?: string
      actionable?: boolean
      settledReason?: string
    }
    capabilities?: { canRetrySamePolicy?: boolean; canChangeModeLive?: boolean }
  }
}

export interface OrchestrationDeliveryMeta {
  workers: OrchestrationDeliveryWorker[]
}

export interface Compaction {
  kind: 'compaction'
  id?: string
  status: 'loading' | 'completed' | 'failed' | 'canceled' | 'unconfirmed'
  trigger?: 'manual' | 'auto'
  beforeTokens?: number
  afterTokens?: number
  windowTokens?: number
  error?: string
}

export type Item =
  /** `images`: the names of the pictures it was sent with; their bytes are asked for (`messagePictures`). */
  | {
      kind: 'user'
      text: string
      messageId?: string
      at?: string
      images?: string[]
      /** Who said it, when not the owner: `orchestration`, or `limit` (Aries, the usage limit lifted: `continueAt`). */
      source?: string
      orchestration?: OrchestrationDeliveryMeta
      /** `source: 'peer'`: the other conversation whose agent wrote it. */
      from?: { agentId: string; title: string; provider?: string }
    }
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
  | Compaction
  | {
      kind: 'retry'
      attempt: number
      max: number
      status?: number
      error: string
      delayMs: number
      /** `'aries'` for host-level network recovery, or provider family (`'claude'`, `'codex'`, `'gemini'`). */
      source?: string
      /** True while host recovery is waiting for network connectivity before dispatching the next attempt. */
      waitingForNetwork?: boolean
      /** True once host recovery has dispatched the resume/retry attempt and is waiting on the provider. */
      resuming?: boolean
    }
  | {
      kind: 'handoff'
      fromProvider: string
      fromModel?: string
      toProvider: string
      toModel?: string
      summary?: string
      at?: string
    }

const str = (v: unknown, key: string): string | undefined => {
  const x = (v as Json | null)?.[key]
  return typeof x === 'string' ? x : undefined
}

function compactionOf(value: Json): Compaction {
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
  const { status, trigger } = value
  return {
    kind: 'compaction',
    id: str(value, 'compactionId') || undefined,
    status:
      status === 'loading' || status === 'completed' || status === 'failed' || status === 'canceled'
        ? status
        : 'unconfirmed',
    trigger: trigger === 'auto' || trigger === 'manual' ? trigger : undefined,
    beforeTokens: count(value.beforeTokens),
    afterTokens: count(value.afterTokens),
    windowTokens: count(value.windowTokens) || undefined,
    error: str(value, 'error')?.trim() || undefined,
  }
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
      const orchestration = orchestrationMetaOf((v as Json).orchestration)
      const f = (v as Json).from
      const fromId = f && typeof f === 'object' ? str(f, 'agentId') : undefined
      const from = fromId
        ? {
            agentId: fromId,
            title: str(f, 'title') ?? '',
            ...(str(f, 'provider') ? { provider: str(f, 'provider') } : {}),
          }
        : undefined
      return {
        kind: 'user',
        text,
        messageId: str(v, 'messageId'),
        at: str(v, 'at'),
        ...(images.length ? { images } : {}),
        ...(source ? { source } : {}),
        ...(orchestration ? { orchestration } : {}),
        ...(from ? { from } : {}),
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
      const name = str(v, 'name') ?? ''
      // Computer use: shown by what it did, in which app.
      const computer = computerTool(name) !== null
      return {
        kind: 'tool',
        callId: str(v, 'callId') ?? '',
        name,
        detailType: computer ? 'computer' : (str(detail, 'type') ?? ''),
        status: str(v, 'status') ?? '',
        summary: computer ? computerApp(detail.input) : summarizeTool(detail),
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
    case 'retry': {
      const rec = v as Json
      const num = (k: string) =>
        typeof rec[k] === 'number' && Number.isFinite(rec[k]) ? (rec[k] as number) : undefined
      const status = num('status')
      const source = str(v, 'source')
      const waitingForNetwork = rec.waitingForNetwork === true ? true : undefined
      const resuming = rec.resuming === true ? true : undefined
      return {
        kind: 'retry',
        attempt: num('attempt') ?? 1,
        max: num('max') ?? 0,
        status,
        error: str(v, 'error') ?? '',
        delayMs: num('delayMs') ?? 0,
        ...(source ? { source } : {}),
        ...(waitingForNetwork ? { waitingForNetwork } : {}),
        ...(resuming ? { resuming } : {}),
      }
    }
    case 'notification': {
      const message = str(v, 'message') ?? ''
      return retryOf(message) ?? { kind: 'notice', message }
    }
    case 'compaction':
      return compactionOf(v as Json)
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

function applyLiveInPlace(out: Item[], incoming: Item): boolean {
  const last = out[out.length - 1]
  switch (incoming.kind) {
    case 'assistant':
      if (last?.kind === 'assistant') {
        out[out.length - 1] = { ...last, text: last.text + incoming.text, at: incoming.at ?? last.at }
        return true
      }
      if (incoming.text.trim()) {
        out.push(incoming)
        return true
      }
      return false
    case 'reasoning':
      if (last?.kind === 'reasoning') out[out.length - 1] = { ...last, text: last.text + incoming.text }
      else out.push(incoming)
      return true
    case 'tool': {
      if (!incoming.callId) break
      for (let i = out.length - 1; i >= 0; i--) {
        const row = out[i]
        if (row.kind === 'tool' && row.callId === incoming.callId) {
          out[i] = incoming
          return true
        }
      }
      out.push(incoming)
      return true
    }
    case 'user': {
      const start = Math.max(0, out.length - 4)
      for (let i = start; i < out.length; i++) {
        const row = out[i]
        if (
          row.kind === 'user' &&
          ((incoming.messageId !== undefined && row.messageId === incoming.messageId) ||
            (row.messageId === undefined && incoming.messageId === undefined && row.text === incoming.text))
        ) {
          return false
        }
      }
      out.push(incoming)
      return true
    }
    case 'todo': {
      for (let i = out.length - 1; i >= 0; i--) {
        const row = out[i]
        if (row.kind === 'user') break
        if (row.kind === 'todo') {
          out[i] = incoming
          return true
        }
      }
      out.push(incoming)
      return true
    }
    case 'retry':
      if (last?.kind === 'retry') out[out.length - 1] = incoming
      else out.push(incoming)
      return true
    case 'compaction': {
      for (let index = out.length - 1; index >= 0; index--) {
        const row = out[index]
        if (!incoming.id && row.kind === 'user') break
        if (row.kind === 'compaction' && row.id === incoming.id && (row.id || row.status === 'loading')) {
          if (row.status === 'loading' || incoming.status !== 'loading') out[index] = incoming
          return true
        }
      }
      out.push(incoming)
      return true
    }
  }
  out.push(incoming)
  return true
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
  // Fast no-op checks before allocating a shallow copy.
  if (incoming.kind === 'assistant' && last?.kind !== 'assistant' && !incoming.text.trim()) return items
  if (incoming.kind === 'user') {
    const start = Math.max(0, items.length - 4)
    for (let i = start; i < items.length; i++) {
      const row = items[i]
      if (
        row.kind === 'user' &&
        ((incoming.messageId !== undefined && row.messageId === incoming.messageId) ||
          (row.messageId === undefined && incoming.messageId === undefined && row.text === incoming.text))
      ) {
        return items
      }
    }
  }
  const out = items.slice()
  applyLiveInPlace(out, incoming)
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

/** A page of the service's rows, each compaction, retry run and turn's task list as its one row. */
export function settled(rows: Item[]): Item[] {
  const items: Item[] = []
  let turnTodoIdx = -1
  for (const row of rows) {
    if (row.kind === 'user') {
      turnTodoIdx = -1
      items.push(row)
    } else if (row.kind === 'todo') {
      if (turnTodoIdx >= 0) items[turnTodoIdx] = row
      else {
        turnTodoIdx = items.length
        items.push(row)
      }
    } else if (row.kind === 'retry') {
      const last = items[items.length - 1]
      if (last?.kind === 'retry') items[items.length - 1] = row
      else items.push(row)
    } else if (row.kind === 'compaction') {
      applyLiveInPlace(items, row)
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

export interface TimelineTailEvent {
  epoch: string
  seq: number
  item: Item
}

export interface TimelineTailState {
  items: Item[]
  hasOlder?: boolean
  startCursor?: Cursor
  endCursor?: Cursor
}

/** Reconciles a fetched tail with rows streamed while that fetch was in flight. */
export function mergeTimelineTail(
  current: TimelineTailState,
  page: TimelinePage,
  events: readonly TimelineTailEvent[],
  keepUnconfirmed: (shown: Item[], record: Item[]) => Item[],
): TimelineTailState {
  const sameUser = (a: Extract<Item, { kind: 'user' }>, b: Extract<Item, { kind: 'user' }>): boolean => {
    if (a.messageId !== undefined || b.messageId !== undefined)
      return a.messageId !== undefined && a.messageId === b.messageId
    return a.text === b.text
  }
  const newer = !!(
    current.endCursor &&
    page.endCursor &&
    current.endCursor.epoch === page.endCursor.epoch &&
    current.endCursor.seq > page.endCursor.seq
  )
  const lastUser = [...page.items].reverse().find((item) => item.kind === 'user')
  const anchored = !!(lastUser && current.items.some((item) => item.kind === 'user' && sameUser(item, lastUser)))
  if (newer && anchored) return current

  const sameEpoch = !!(current.endCursor && page.endCursor && current.endCursor.epoch === page.endCursor.epoch)
  const firstPageUser = page.items.find((item) => item.kind === 'user')
  const pageStartInCurrent = firstPageUser
    ? current.items.findIndex((item) => item.kind === 'user' && sameUser(item, firstPageUser))
    : -1
  const moreLoaded = sameEpoch && current.items.length > page.items.length
  const retainWhole =
    moreLoaded &&
    (!firstPageUser || pageStartInCurrent < 0 || current.hasOlder === false) &&
    (!current.endCursor || !page.endCursor || current.endCursor.seq >= page.endCursor.seq)
  const stitchTail = moreLoaded && !retainWhole && firstPageUser && pageStartInCurrent > 0

  const epoch = page.endCursor?.epoch ?? current.endCursor?.epoch
  const replay = events
    .filter((event) => (!epoch || event.epoch === epoch) && (!page.endCursor || event.seq > page.endCursor.seq))
    .slice()
    .sort((a, b) => a.seq - b.seq)
  const base = retainWhole
    ? current.items
    : stitchTail
      ? [...current.items.slice(0, pageStartInCurrent), ...page.items.slice(page.items.indexOf(firstPageUser))]
      : page.items
  const items = retainWhole ? base : keepUnconfirmed(current.items, base)
  if (retainWhole)
    return {
      items,
      hasOlder: current.hasOlder,
      startCursor: current.startCursor,
      endCursor: current.endCursor ?? page.endCursor,
    }
  if (replay.length === 0)
    return {
      items,
      hasOlder: stitchTail ? current.hasOlder : page.hasOlder,
      startCursor: stitchTail ? current.startCursor : page.startCursor,
      endCursor: page.endCursor,
    }
  return {
    items: replay.reduce((rows, event) => applyLive(rows, event.item), items),
    hasOlder: stitchTail ? current.hasOlder : page.hasOlder,
    startCursor: stitchTail ? current.startCursor : page.startCursor,
    endCursor: { epoch: replay[replay.length - 1].epoch, seq: replay[replay.length - 1].seq },
  }
}

function orchestrationMetaOf(v: unknown): OrchestrationDeliveryMeta | undefined {
  if (!v || typeof v !== 'object') return undefined
  const raw = (v as Json).workers
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const workers: OrchestrationDeliveryWorker[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const e = entry as Json
    const label = str(e, 'label') ?? str(e, 'workerId') ?? ''
    if (!label) continue
    const ds = e.diffStat && typeof e.diffStat === 'object' ? (e.diffStat as Json) : undefined
    const diffStat = ds
      ? {
          additions: typeof ds.additions === 'number' ? ds.additions : 0,
          deletions: typeof ds.deletions === 'number' ? ds.deletions : 0,
          files: Array.isArray(ds.files) ? ds.files.filter((f): f is string => typeof f === 'string') : [],
        }
      : undefined
    const ex = e.execution && typeof e.execution === 'object' ? (e.execution as Json) : undefined
    const ws = e.workerState && typeof e.workerState === 'object' ? (e.workerState as Json) : undefined
    const interruption = ws?.interruption && typeof ws.interruption === 'object' ? (ws.interruption as Json) : undefined
    const deliverable = ws?.deliverable && typeof ws.deliverable === 'object' ? (ws.deliverable as Json) : undefined
    const capabilities = ws?.capabilities && typeof ws.capabilities === 'object' ? (ws.capabilities as Json) : undefined
    workers.push({
      workerId: str(e, 'workerId') ?? '',
      label,
      provider: str(e, 'provider') ?? '',
      model: str(e, 'model'),
      role: str(e, 'role'),
      status: str(e, 'status') ?? 'completed',
      group: str(e, 'group'),
      isolation: str(e, 'isolation'),
      ...(diffStat ? { diffStat } : {}),
      error: str(e, 'error'),
      ...(ex
        ? {
            execution: {
              phase: str(ex, 'phase'),
              reason: str(ex, 'reason'),
              detail: str(ex, 'detail'),
            },
          }
        : {}),
      ...(ws
        ? {
            workerState: {
              phase: str(ws, 'phase'),
              ...(interruption
                ? { interruption: { code: str(interruption, 'code'), message: str(interruption, 'message') } }
                : {}),
              ...(deliverable
                ? {
                    deliverable: {
                      kind: str(deliverable, 'kind'),
                      owner: str(deliverable, 'owner'),
                      actionable: typeof deliverable.actionable === 'boolean' ? deliverable.actionable : undefined,
                      settledReason: str(deliverable, 'settledReason'),
                    },
                  }
                : {}),
              ...(capabilities
                ? {
                    capabilities: {
                      canRetrySamePolicy:
                        typeof capabilities.canRetrySamePolicy === 'boolean'
                          ? capabilities.canRetrySamePolicy
                          : undefined,
                      canChangeModeLive:
                        typeof capabilities.canChangeModeLive === 'boolean'
                          ? capabilities.canChangeModeLive
                          : undefined,
                    },
                  }
                : {}),
            },
          }
        : {}),
    })
  }
  return workers.length ? { workers } : undefined
}

/**
 * Extracts structured delivered worker summaries from an orchestration user message:
 * - Prefers durable `item.orchestration.workers` metadata when present.
 * - Falls back to a safe tail-anchored parser for legacy timelines (preserving
 *   parentheses inside worker labels and stripping internal gateway prefixes from
 *   legacy `Coalesced results from N workers` bullets).
 */
export function parseOrchestrationDelivery(
  item: Pick<Extract<Item, { kind: 'user' }>, 'text' | 'orchestration'>,
): OrchestrationDeliveryWorker[] {
  if (item.orchestration?.workers?.length) return item.orchestration.workers
  const lines = item.text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  if (!lines.length) return []
  const first = lines[0]

  // Single worker: `Worker result: <label (may contain parens)> (<provider>, <status>)`
  const single = /^Worker result:\s*(.+)\s+\(([^(),]+),\s*(completed|interrupted|failed|canceled)\)\s*$/i.exec(first)
  if (single) {
    return [
      {
        workerId: '',
        label: single[1].trim(),
        provider: single[2].trim(),
        status: single[3].toLowerCase(),
      },
    ]
  }

  // Coalesced batch: `Coalesced results from N workers` followed by `- <label> (<who>) · <status>`
  if (/^Coalesced results from \d+ workers$/i.test(first)) {
    const out: OrchestrationDeliveryWorker[] = []
    for (const line of lines.slice(1)) {
      const m = /^-\s*(.+)\s+\(([^()]+)\)\s*·\s*(completed|interrupted|failed|canceled)\s*$/i.exec(line)
      if (!m) continue
      const who = m[2].trim()
      const slash = who.indexOf('/')
      const provider = slash > 0 ? who.slice(0, slash) : who
      const rawModel = slash > 0 ? who.slice(slash + 1) : undefined
      const model = rawModel?.includes('/') ? rawModel.slice(rawModel.lastIndexOf('/') + 1) : rawModel
      out.push({
        workerId: '',
        label: m[1].trim(),
        provider,
        ...(model ? { model } : {}),
        status: m[3].toLowerCase(),
      })
    }
    if (out.length) return out
  }

  return [{ workerId: '', label: first, provider: '', status: 'completed' }]
}

/** A `fetch_agent_timeline_response`'s rows and where they begin and end. */
export function pageOf(payload: Json): TimelinePage {
  const entries = Array.isArray(payload.entries) ? (payload.entries as Json[]) : []
  const epoch = str(payload, 'epoch')
  const first = entries[0]
  const last = entries[entries.length - 1]
  const startCursor =
    payload.startCursor && typeof payload.startCursor === 'object' ? (payload.startCursor as Json) : null
  const endCursor = payload.endCursor && typeof payload.endCursor === 'object' ? (payload.endCursor as Json) : null
  const seqOf = (e: Json | undefined, key: 'seqStart' | 'seqEnd') =>
    typeof e?.[key] === 'number' ? (e[key] as number) : typeof e?.seq === 'number' ? (e.seq as number) : undefined
  const start = typeof startCursor?.seq === 'number' ? startCursor.seq : seqOf(first, 'seqStart')
  const end = typeof endCursor?.seq === 'number' ? endCursor.seq : seqOf(last, 'seqEnd')
  return {
    items: settled(entries.map((e) => itemOf(e.item ?? e)).filter((i): i is Item => !!i)),
    startCursor: epoch && start !== undefined ? { epoch, seq: start } : undefined,
    endCursor: epoch && end !== undefined ? { epoch, seq: end } : undefined,
    hasOlder: payload.hasOlder === true,
  }
}
