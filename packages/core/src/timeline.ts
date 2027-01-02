import { computerApp, computerTool } from './computer'
import { str } from './model'
import { mergeTurnSubagentsSnapshot, type TurnSubagentsSnapshot, turnSubagentsSnapshotOf } from './turnSubagents'

type Json = Record<string, unknown>

export interface TodoLine {
  done: boolean
  text: string
  doing?: string
}

export function isTodoComplete(lines: TodoLine[]): boolean {
  return lines.length > 0 && lines.every((l) => l.done)
}

export interface Earlier {
  user?: Extract<Item, { kind: 'user' }>
  todo?: Extract<Item, { kind: 'todo' }>
}

export function activeTodos(items: Item[] | undefined, earlier?: Earlier): TodoLine[] | null {
  if (!items) return null
  const active = (lines: TodoLine[]) => (lines.length > 0 && !isTodoComplete(lines) ? lines : null)
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'todo') return active(it.lines)
  }
  return earlier?.todo ? active(earlier.todo.lines) : null
}

function todoSignature(lines: TodoLine[]): string {
  return lines.map((l) => l.text.trim()).join('\0')
}

export function visibleInlineTodos(items: Item[], docked: boolean): Set<number> {
  let lastTodoIdx = -1
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === 'todo') {
      lastTodoIdx = i
      break
    }
  }
  const visible = new Set<number>()
  if (lastTodoIdx < 0) return visible
  let lastCompletedSig: string | null = null
  for (let i = 0; i <= lastTodoIdx; i++) {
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
  kind?: string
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
  | {
      kind: 'user'
      text: string
      messageId?: string
      at?: string
      images?: string[]
      source?: string
      orchestration?: OrchestrationDeliveryMeta
      from?: { agentId: string; title: string; provider?: string }
    }
  | { kind: 'assistant'; text: string; at?: string }
  | { kind: 'reasoning'; text: string }
  | {
      kind: 'tool'
      callId: string
      name: string
      detailType: string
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
      source?: string
      waitingForNetwork?: boolean
      resuming?: boolean
    }
  | {
      kind: 'handoff'
      fromProvider: string
      fromModel?: string
      fromAgentHost?: string
      toProvider: string
      toModel?: string
      toAgentHost?: string
      summary?: string
      at?: string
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

const itemStableIds = new WeakMap<Item, string>()
let nextStableItemId = 1

export function stableItemId(item: Item | undefined): string | undefined {
  return item ? itemStableIds.get(item) : undefined
}

function stampItem(item: Item, id?: string): Item {
  if (id !== undefined) itemStableIds.set(item, id)
  else if (!itemStableIds.has(item)) itemStableIds.set(item, `i:${nextStableItemId++}`)
  return item
}

function carryItemId(from: Item, to: Item): void {
  const prev = itemStableIds.get(from)
  if (prev) itemStableIds.set(to, prev)
}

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
      const messageId = str(v, 'messageId')
      return stampItem(
        {
          kind: 'user',
          text,
          messageId,
          at: str(v, 'at'),
          ...(images.length ? { images } : {}),
          ...(source ? { source } : {}),
          ...(orchestration ? { orchestration } : {}),
          ...(from ? { from } : {}),
        },
        messageId ? `u:${messageId}` : undefined,
      )
    }
    case 'assistant_message': {
      const session = runningElsewhere(text)
      if (session)
        return stampItem({
          kind: 'error',
          message: `This conversation is open somewhere else: a Claude Code session in a terminal or in the background (${session}). Close it there first to go on here: claude stop ${session}`,
        })
      return stampItem({ kind: 'assistant', text, at: str(v, 'at') })
    }
    case 'reasoning':
      return stampItem({ kind: 'reasoning', text })
    case 'tool_call': {
      const detail = ((v as Json).detail as Json | undefined) ?? {}
      const error = (v as Json).error
      const at = str(v, 'at')
      const name = str(v, 'name') ?? ''
      const computer = computerTool(name) !== null
      return stampItem({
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
      })
    }
    case 'todo': {
      const items = (v as Json).items
      return stampItem({
        kind: 'todo',
        live: (v as Json).tasks === true,
        lines: (Array.isArray(items) ? items : []).map((t) => {
          const status = str(t, 'status')
          const done = (t as Json).completed === true || status === 'completed'
          const lineText = str(t, 'text') ?? ''
          const doing = status === 'in_progress' && !done ? str(t, 'activeForm')?.trim() || lineText : undefined
          return { done, text: lineText, doing }
        }),
      })
    }
    case 'error':
      return stampItem({ kind: 'error', message: str(v, 'message') ?? '' })
    case 'retry': {
      const rec = v as Json
      const num = (k: string) =>
        typeof rec[k] === 'number' && Number.isFinite(rec[k]) ? (rec[k] as number) : undefined
      const status = num('status')
      const source = str(v, 'source')
      const waitingForNetwork = rec.waitingForNetwork === true ? true : undefined
      const resuming = rec.resuming === true ? true : undefined
      return stampItem({
        kind: 'retry',
        attempt: num('attempt') ?? 1,
        max: num('max') ?? 0,
        status,
        error: str(v, 'error') ?? '',
        delayMs: num('delayMs') ?? 0,
        ...(source ? { source } : {}),
        ...(waitingForNetwork ? { waitingForNetwork } : {}),
        ...(resuming ? { resuming } : {}),
      })
    }
    case 'notification': {
      const message = str(v, 'message') ?? ''
      return stampItem(retryOf(message) ?? { kind: 'notice', message })
    }
    case 'compaction':
      return stampItem(compactionOf(v as Json))
    case 'handoff': {
      const toProvider = str(v, 'toProvider') ?? ''
      if (!toProvider) return null
      const fromAgentHost = str((v as Json).fromAgentHost, 'name')
      const toAgentHost = str((v as Json).toAgentHost, 'name')
      return stampItem({
        kind: 'handoff',
        fromProvider: str(v, 'fromProvider') ?? '',
        fromModel: str(v, 'fromModel'),
        ...(fromAgentHost ? { fromAgentHost } : {}),
        toProvider,
        toModel: str(v, 'toModel'),
        ...(toAgentHost ? { toAgentHost } : {}),
        summary: str(v, 'summary'),
        at: str(v, 'at'),
      })
    }
    default:
      return null
  }
}

export function cutBefore(items: Item[], messageId: string): Item[] {
  const at = items.findIndex((i) => i.kind === 'user' && i.messageId === messageId)
  return at < 0 ? items : items.slice(0, at)
}

const saysMore = (row: Item, incoming: Extract<Item, { kind: 'user' }>): boolean =>
  row.kind === 'user' &&
  incoming.messageId !== undefined &&
  ((!!incoming.images && !row.images) || (!!incoming.source && !row.source) || (!!incoming.from && !row.from))

interface ItemIndex {
  map: Map<string, number>
  delta: readonly [string, number][]
  len: number
  owner: Item[] | null
}

const itemIndexCache = new WeakMap<Item[], ItemIndex>()
const INDEX_DELTA_LIMIT = 32

function populateItemMap(items: Item[], map: Map<string, number>): void {
  for (let i = 0; i < items.length; i++) {
    const row = items[i]
    if (row.kind === 'tool' && row.callId) map.set(`t:${row.callId}`, i)
    else if (row.kind === 'compaction' && row.id) map.set(`c:${row.id}`, i)
  }
}

function buildItemIndex(items: Item[], owned: boolean): ItemIndex {
  const map = new Map<string, number>()
  populateItemMap(items, map)
  const idx: ItemIndex = { map, delta: [], len: items.length, owner: owned ? items : null }
  itemIndexCache.set(items, idx)
  return idx
}

function getSharedIndex(items: Item[]): ItemIndex {
  const cached = itemIndexCache.get(items)
  if (cached && cached.len === items.length) return cached
  return buildItemIndex(items, false)
}

function getOwnedIndex(out: Item[], source?: Item[]): ItemIndex {
  const cached = itemIndexCache.get(out)
  if (cached && cached.len === out.length) {
    if (cached.owner === out) return cached
    const map = new Map(cached.map)
    for (let i = 0; i < cached.delta.length; i++) map.set(cached.delta[i][0], cached.delta[i][1])
    const owned: ItemIndex = { map, delta: [], len: out.length, owner: out }
    itemIndexCache.set(out, owned)
    return owned
  }
  if (source) {
    const src = itemIndexCache.get(source)
    if (src && src.len === out.length) {
      const map = new Map(src.map)
      for (let i = 0; i < src.delta.length; i++) map.set(src.delta[i][0], src.delta[i][1])
      const owned: ItemIndex = { map, delta: [], len: out.length, owner: out }
      itemIndexCache.set(out, owned)
      return owned
    }
  }
  return buildItemIndex(out, true)
}

function lookupIndexed(
  items: Item[],
  idx: ItemIndex,
  key: string,
  kind: 'tool' | 'compaction',
  id: string,
): { at: number; idx: ItemIndex } {
  let at: number | undefined
  for (let i = idx.delta.length - 1; i >= 0; i--) {
    if (idx.delta[i][0] === key) {
      at = idx.delta[i][1]
      break
    }
  }
  if (at === undefined) at = idx.map.get(key)
  if (at === undefined) return { at: -1, idx }
  if (at < items.length) {
    const row = items[at]
    if (kind === 'tool' && row.kind === 'tool' && row.callId === id) return { at, idx }
    if (kind === 'compaction' && row.kind === 'compaction' && row.id === id) return { at, idx }
  }
  if (idx.owner === items) {
    idx.map.clear()
    populateItemMap(items, idx.map)
    idx.delta = []
    idx.len = items.length
    const fresh = idx.map.get(key)
    return { at: fresh === undefined ? -1 : fresh, idx }
  }
  const rebuilt = buildItemIndex(items, false)
  const fresh = rebuilt.map.get(key)
  return { at: fresh === undefined ? -1 : fresh, idx: rebuilt }
}

function attachNextIndex(out: Item[], base: ItemIndex, addedKey?: string, addedPos?: number): void {
  if (base.owner === out) {
    if (addedKey !== undefined && addedPos !== undefined) base.map.set(addedKey, addedPos)
    base.len = out.length
    return
  }
  if (addedKey === undefined || addedPos === undefined) {
    base.owner = null
    itemIndexCache.set(out, { map: base.map, delta: base.delta, len: out.length, owner: null })
    return
  }
  if (base.delta.length < INDEX_DELTA_LIMIT) {
    base.owner = null
    itemIndexCache.set(out, {
      map: base.map,
      delta: [...base.delta, [addedKey, addedPos]],
      len: out.length,
      owner: null,
    })
    return
  }
  const map = new Map(base.map)
  for (let i = 0; i < base.delta.length; i++) map.set(base.delta[i][0], base.delta[i][1])
  map.set(addedKey, addedPos)
  itemIndexCache.set(out, { map, delta: [], len: out.length, owner: null })
}

function stampIncoming(incoming: Item, newId?: string): void {
  if (newId) {
    if (incoming.kind === 'user' && incoming.messageId) stampItem(incoming, `u:${incoming.messageId}`)
    else stampItem(incoming, newId)
  } else if (incoming.kind === 'user' && incoming.messageId) {
    stampItem(incoming, `u:${incoming.messageId}`)
  } else {
    stampItem(incoming)
  }
}

function applyLiveInPlace(out: Item[], incoming: Item, idx?: ItemIndex, newId?: string): boolean {
  const last = out[out.length - 1]
  switch (incoming.kind) {
    case 'assistant':
      if (last?.kind === 'assistant') {
        const next: Item = { ...last, text: last.text + incoming.text, at: incoming.at ?? last.at }
        carryItemId(last, next)
        out[out.length - 1] = next
        if (idx) attachNextIndex(out, idx)
        return true
      }
      if (incoming.text.trim()) {
        stampIncoming(incoming, newId)
        out.push(incoming)
        if (idx) attachNextIndex(out, idx)
        return true
      }
      if (idx) attachNextIndex(out, idx)
      return false
    case 'reasoning':
      if (last?.kind === 'reasoning') {
        const next: Item = { ...last, text: last.text + incoming.text }
        carryItemId(last, next)
        out[out.length - 1] = next
      } else {
        stampIncoming(incoming, newId)
        out.push(incoming)
      }
      if (idx) attachNextIndex(out, idx)
      return true
    case 'tool': {
      if (!incoming.callId) break
      const key = `t:${incoming.callId}`
      if (idx) {
        const { at, idx: curIdx } = lookupIndexed(out, idx, key, 'tool', incoming.callId)
        if (at >= 0) {
          carryItemId(out[at], incoming)
          out[at] = incoming
          attachNextIndex(out, curIdx)
          return true
        }
        stampIncoming(incoming, newId)
        const pos = out.length
        out.push(incoming)
        attachNextIndex(out, curIdx, key, pos)
        return true
      }
      for (let i = out.length - 1; i >= 0; i--) {
        const row = out[i]
        if (row.kind === 'tool' && row.callId === incoming.callId) {
          carryItemId(row, incoming)
          out[i] = incoming
          return true
        }
      }
      stampIncoming(incoming, newId)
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
          if (!saysMore(row, incoming)) {
            if (idx) attachNextIndex(out, idx)
            return false
          }
          carryItemId(row, incoming)
          out[i] = incoming
          if (idx) attachNextIndex(out, idx)
          return true
        }
      }
      stampIncoming(incoming, newId)
      out.push(incoming)
      if (idx) attachNextIndex(out, idx)
      return true
    }
    case 'todo': {
      for (let i = out.length - 1; i >= 0; i--) {
        const row = out[i]
        if (row.kind === 'user') break
        if (row.kind === 'todo') {
          carryItemId(row, incoming)
          out[i] = incoming
          if (idx) attachNextIndex(out, idx)
          return true
        }
      }
      stampIncoming(incoming, newId)
      out.push(incoming)
      if (idx) attachNextIndex(out, idx)
      return true
    }
    case 'retry':
      if (last?.kind === 'retry') {
        carryItemId(last, incoming)
        out[out.length - 1] = incoming
      } else {
        stampIncoming(incoming, newId)
        out.push(incoming)
      }
      if (idx) attachNextIndex(out, idx)
      return true
    case 'compaction': {
      if (incoming.id && idx) {
        const key = `c:${incoming.id}`
        const { at, idx: curIdx } = lookupIndexed(out, idx, key, 'compaction', incoming.id)
        if (at >= 0) {
          const row = out[at]
          if (row.kind === 'compaction' && (row.status === 'loading' || incoming.status !== 'loading')) {
            carryItemId(row, incoming)
            out[at] = incoming
          }
          attachNextIndex(out, curIdx)
          return true
        }
        stampIncoming(incoming, newId)
        const pos = out.length
        out.push(incoming)
        attachNextIndex(out, curIdx, key, pos)
        return true
      }
      for (let index = out.length - 1; index >= 0; index--) {
        const row = out[index]
        if (!incoming.id && row.kind === 'user') break
        if (row.kind === 'compaction' && row.id === incoming.id && (row.id || row.status === 'loading')) {
          if (row.status === 'loading' || incoming.status !== 'loading') {
            carryItemId(row, incoming)
            out[index] = incoming
          }
          if (idx) attachNextIndex(out, idx)
          return true
        }
      }
      stampIncoming(incoming, newId)
      out.push(incoming)
      if (idx) attachNextIndex(out, idx)
      return true
    }
  }
  stampIncoming(incoming, newId)
  out.push(incoming)
  if (idx) attachNextIndex(out, idx)
  return true
}

export function applyLive(items: Item[], incoming: Item): Item[] {
  const last = items[items.length - 1]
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
        if (saysMore(row, incoming)) break
        return items
      }
    }
  }
  const cachedIdx = itemIndexCache.get(items)
  const validIdx =
    cachedIdx && cachedIdx.len === items.length
      ? cachedIdx
      : (incoming.kind === 'tool' && incoming.callId) ||
          (incoming.kind === 'compaction' && incoming.id) ||
          items.length >= 16
        ? getSharedIndex(items)
        : undefined
  const out = items.slice()
  applyLiveInPlace(out, incoming, validIdx)
  return out
}

export function applyLiveBatch(items: Item[], incoming: readonly Item[]): Item[] {
  if (incoming.length === 0) return items
  if (incoming.length === 1) return applyLive(items, incoming[0])
  const out = items.slice()
  const idx = getOwnedIndex(out, items)
  let changed = false
  for (let i = 0; i < incoming.length; i++) {
    if (applyLiveInPlace(out, incoming[i], idx)) changed = true
  }
  idx.owner = null
  return changed ? out : items
}

export function joinLiveInPlace(
  out: Item[],
  endCursor: Cursor | undefined,
  item: Item,
  event: Json,
): { changed: boolean; endCursor?: Cursor; gap?: true } | null {
  const epoch = str(event, 'epoch')
  const at = epoch && typeof event.seq === 'number' ? { epoch, seq: event.seq } : undefined
  if (at && endCursor?.epoch === at.epoch && at.seq <= endCursor.seq) return null
  const next = !!at && endCursor?.epoch === at.epoch && at.seq === endCursor.seq + 1
  const idx = getOwnedIndex(out)
  const seqId = at ? `s:${at.epoch}:${at.seq}` : undefined
  const changed = applyLiveInPlace(out, item, idx, seqId)
  return { changed, endCursor: at ?? endCursor, ...(next ? {} : { gap: true as const }) }
}

export function joinLive(
  rows: { items: Item[]; endCursor?: Cursor },
  item: Item,
  event: Json,
): { items: Item[]; endCursor?: Cursor; gap?: true } | null {
  const epoch = str(event, 'epoch')
  const at = epoch && typeof event.seq === 'number' ? { epoch, seq: event.seq } : undefined
  const end = rows.endCursor
  if (at && end?.epoch === at.epoch && at.seq <= end.seq) return null
  const next = !!at && end?.epoch === at.epoch && at.seq === end.seq + 1
  const seqId = at ? `s:${at.epoch}:${at.seq}` : undefined
  const last = rows.items[rows.items.length - 1]
  if (item.kind === 'assistant' && last?.kind !== 'assistant' && !item.text.trim()) {
    return { items: rows.items, endCursor: at ?? end, ...(next ? {} : { gap: true as const }) }
  }
  const cachedIdx = itemIndexCache.get(rows.items)
  const validIdx =
    cachedIdx && cachedIdx.len === rows.items.length
      ? cachedIdx
      : (item.kind === 'tool' && item.callId) || (item.kind === 'compaction' && item.id) || rows.items.length >= 16
        ? getSharedIndex(rows.items)
        : undefined
  const out = rows.items.slice()
  const changed = applyLiveInPlace(out, item, validIdx, seqId)
  return { items: changed ? out : rows.items, endCursor: at ?? end, ...(next ? {} : { gap: true as const }) }
}

export function settled(rows: Item[]): Item[] {
  const items: Item[] = []
  const idx = buildItemIndex(items, true)
  let turnTodoIdx = -1
  for (const row of rows) {
    if (row.kind === 'user') {
      turnTodoIdx = -1
      items.push(row)
      idx.len = items.length
    } else if (row.kind === 'todo') {
      if (turnTodoIdx >= 0) {
        carryItemId(items[turnTodoIdx], row)
        items[turnTodoIdx] = row
      } else {
        turnTodoIdx = items.length
        items.push(row)
        idx.len = items.length
      }
    } else if (row.kind === 'retry') {
      const last = items[items.length - 1]
      if (last?.kind === 'retry') {
        carryItemId(last, row)
        items[items.length - 1] = row
      } else {
        items.push(row)
        idx.len = items.length
      }
    } else if (row.kind === 'compaction') {
      applyLiveInPlace(items, row, idx)
    } else {
      if (row.kind === 'tool' && row.callId) idx.map.set(`t:${row.callId}`, items.length)
      items.push(row)
      idx.len = items.length
    }
  }
  idx.owner = null
  return items
}

export interface Cursor {
  epoch: string
  seq: number
}

export interface LeadingTurnPrefix {
  startedAt?: string
  latestMs?: number
  steps: number
  dockedSteps: number
  blocked: boolean
  runningCallIds?: string[]
  lastToolFailed: boolean
}

function leadingTurnPrefixOf(value: unknown): LeadingTurnPrefix | undefined {
  if (!value || typeof value !== 'object') return
  const { steps, dockedSteps, startedAt, latestMs, blocked, runningCallIds, lastToolFailed } = value as Json
  if (
    typeof steps !== 'number' ||
    !Number.isSafeInteger(steps) ||
    steps < 0 ||
    typeof dockedSteps !== 'number' ||
    !Number.isSafeInteger(dockedSteps) ||
    dockedSteps < 0 ||
    dockedSteps > steps ||
    typeof blocked !== 'boolean' ||
    typeof lastToolFailed !== 'boolean'
  )
    return
  return {
    ...(typeof startedAt === 'string' ? { startedAt } : {}),
    ...(typeof latestMs === 'number' && Number.isFinite(latestMs) ? { latestMs } : {}),
    steps,
    dockedSteps,
    blocked,
    ...(Array.isArray(runningCallIds) &&
    runningCallIds.length &&
    runningCallIds.every((id) => typeof id === 'string' && id.length > 0)
      ? { runningCallIds }
      : {}),
    lastToolFailed,
  }
}

function leadingTurnOf({
  leadingTurnKey,
  leadingTurnPrefix,
}: Pick<TimelinePage, 'leadingTurnKey' | 'leadingTurnPrefix'>) {
  if (!leadingTurnKey) return {}
  return { leadingTurnKey, ...(leadingTurnPrefix ? { leadingTurnPrefix } : {}) }
}

export interface TimelinePage {
  items: Item[]
  startCursor?: Cursor
  endCursor?: Cursor
  hasOlder: boolean
  earlier?: Earlier
  turnSubagents?: TurnSubagentsSnapshot
  leadingTurnKey?: string
  leadingTurnPrefix?: LeadingTurnPrefix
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
  earlier?: Earlier
  turnSubagents?: TurnSubagentsSnapshot
  leadingTurnKey?: string
  leadingTurnPrefix?: LeadingTurnPrefix
  gap?: boolean
}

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
  let lastUser: Extract<Item, { kind: 'user' }> | undefined
  for (let i = page.items.length - 1; i >= 0; i--) {
    const item = page.items[i]
    if (item.kind === 'user') {
      lastUser = item
      break
    }
  }
  const anchored = !!(lastUser && current.items.some((item) => item.kind === 'user' && sameUser(item, lastUser)))
  if (newer && anchored) {
    const turnSubagents = mergeTurnSubagentsSnapshot(current.turnSubagents, page.turnSubagents, 'page')
    return turnSubagents === current.turnSubagents ? current : { ...current, turnSubagents }
  }

  const sameEpoch = !!(current.endCursor && page.endCursor && current.endCursor.epoch === page.endCursor.epoch)
  let firstPageUser: Extract<Item, { kind: 'user' }> | undefined
  let firstPageUserIdx = -1
  for (let i = 0; i < page.items.length; i++) {
    const item = page.items[i]
    if (item.kind === 'user') {
      firstPageUser = item
      firstPageUserIdx = i
      break
    }
  }
  const pageStartInCurrent = firstPageUser
    ? current.items.findIndex((item) => item.kind === 'user' && sameUser(item, firstPageUser))
    : -1
  const moreLoaded = sameEpoch && current.items.length > page.items.length
  const retainWhole =
    moreLoaded &&
    (!firstPageUser || pageStartInCurrent < 0 || current.hasOlder === false) &&
    (!current.endCursor || !page.endCursor || current.endCursor.seq >= page.endCursor.seq)
  const stitchTail = moreLoaded && !retainWhole && firstPageUser && pageStartInCurrent > 0
  const preservedPrefix = retainWhole || stitchTail
  const pageEpoch = page.endCursor?.epoch ?? page.startCursor?.epoch
  const baseTurnSubagents =
    pageEpoch && current.turnSubagents && current.turnSubagents.epoch !== pageEpoch ? undefined : current.turnSubagents
  const turnSubagents = mergeTurnSubagentsSnapshot(
    baseTurnSubagents,
    page.turnSubagents,
    preservedPrefix ? 'page' : 'replace',
  )
  const leadingTurn = leadingTurnOf(preservedPrefix ? current : page)

  const epoch = page.endCursor?.epoch ?? current.endCursor?.epoch
  const replay = events
    .filter((event) => (!epoch || event.epoch === epoch) && (!page.endCursor || event.seq > page.endCursor.seq))
    .slice()
    .sort((a, b) => a.seq - b.seq)
  const base = retainWhole
    ? current.items
    : stitchTail
      ? [...current.items.slice(0, pageStartInCurrent), ...page.items.slice(firstPageUserIdx)]
      : page.items
  const items = retainWhole ? base : keepUnconfirmed(current.items, base)
  if (retainWhole)
    return {
      items,
      hasOlder: current.hasOlder,
      startCursor: current.startCursor,
      endCursor: current.endCursor ?? page.endCursor,
      ...(turnSubagents ? { turnSubagents } : {}),
      ...leadingTurn,
    }
  if (replay.length === 0)
    return {
      items,
      hasOlder: stitchTail ? current.hasOlder : page.hasOlder,
      startCursor: stitchTail ? current.startCursor : page.startCursor,
      endCursor: page.endCursor,
      ...(turnSubagents ? { turnSubagents } : {}),
      ...leadingTurn,
    }
  return {
    items: applyLiveBatch(
      items,
      replay.map((event) => event.item),
    ),
    hasOlder: stitchTail ? current.hasOlder : page.hasOlder,
    startCursor: stitchTail ? current.startCursor : page.startCursor,
    endCursor: { epoch: replay[replay.length - 1].epoch, seq: replay[replay.length - 1].seq },
    ...(turnSubagents ? { turnSubagents } : {}),
    ...leadingTurn,
  }
}

function orchestrationMetaOf(v: unknown): OrchestrationDeliveryMeta | undefined {
  if (!v || typeof v !== 'object') return undefined
  const kind = str(v, 'kind')?.trim() || undefined
  const raw = (v as Json).workers
  if (!Array.isArray(raw) || raw.length === 0) {
    return kind ? { kind, workers: [] } : undefined
  }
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
  return workers.length ? { ...(kind ? { kind } : {}), workers } : kind ? { kind, workers: [] } : undefined
}

export function parseOrchestrationDelivery(
  item: Pick<Extract<Item, { kind: 'user' }>, 'orchestration'>,
): OrchestrationDeliveryWorker[] {
  return item.orchestration?.workers ?? []
}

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
  const parsed: Item[] = []
  const seenSeq = new Set<string>()
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    const item = itemOf(e.item ?? e)
    if (!item) continue
    if (item.kind === 'user' && item.messageId) {
      const uid = `u:${item.messageId}`
      if (!seenSeq.has(uid)) {
        seenSeq.add(uid)
        itemStableIds.set(item, uid)
      } else {
        itemStableIds.set(item, `i:${nextStableItemId++}`)
      }
    } else {
      const seq = seqOf(e, 'seqStart')
      if (epoch && seq !== undefined) {
        const seqId = `s:${epoch}:${seq}`
        if (!seenSeq.has(seqId)) {
          seenSeq.add(seqId)
          itemStableIds.set(item, seqId)
        }
      }
    }
    parsed.push(item)
  }
  const turnSubagents = turnSubagentsSnapshotOf(payload.turnSubagents)
  const leadingTurnKey = str(payload, 'leadingTurnKey')
  const leadingTurnPrefix = leadingTurnPrefixOf(payload.leadingTurnPrefix)
  return {
    items: settled(parsed),
    startCursor: epoch && start !== undefined ? { epoch, seq: start } : undefined,
    endCursor: epoch && end !== undefined ? { epoch, seq: end } : undefined,
    hasOlder: payload.hasOlder === true,
    ...(payload.earlier && typeof payload.earlier === 'object' ? { earlier: earlierOf(payload.earlier as Json) } : {}),
    ...(turnSubagents ? { turnSubagents } : {}),
    ...leadingTurnOf({ leadingTurnKey, leadingTurnPrefix }),
  }
}

function earlierOf(v: Json): Earlier {
  const user = itemOf(v.user)
  const todo = itemOf(v.todo)
  return { ...(user?.kind === 'user' ? { user } : {}), ...(todo?.kind === 'todo' ? { todo } : {}) }
}

export const FIRST_ROWS = 10
export const OLDER_ROWS = 40
const MOST_ROWS = 200

type Ask = (body: Json) => Promise<Json>
const same = (a?: Cursor, b?: Cursor): boolean => a?.epoch === b?.epoch && a?.seq === b?.seq

function joinSince(base: TimelineTailState, payload: Json): TimelineTailState | null {
  const { startCursor: from, endCursor: to } = base
  const page = pageOf(payload)
  const end = page.endCursor
  if (!from || !to || !end || payload.reset !== false || payload.hasNewer === true) return null
  if (end.epoch !== to.epoch || end.seq < to.seq) return null
  const pending = base.leadingTurnPrefix?.runningCallIds
  const refreshed = pending && leadingTurnPrefixOf(payload.refreshedTurnPrefix)
  if (pending && !refreshed) return null
  const state: { items: Item[] | null; idx: ItemIndex | null } = { items: null, idx: null }
  const ensureDraft = (): { items: Item[]; idx: ItemIndex } => {
    if (!state.items) {
      state.items = base.items.slice()
      state.idx = getOwnedIndex(state.items, base.items)
    }
    return { items: state.items, idx: state.idx! }
  }
  let earlier = base.earlier
  for (const row of Array.isArray(payload.entries) ? (payload.entries as Json[]) : []) {
    const item = itemOf(row.item)
    const start = row.seqStart
    if (typeof start !== 'number') return null
    if (!item) continue
    const seqId = `s:${end.epoch}:${start}`
    if (start > to.seq) {
      const draft = ensureDraft()
      applyLiveInPlace(draft.items, item, draft.idx, seqId)
    } else if (start < from.seq) {
      if (item.kind === 'tool' && base.leadingTurnPrefix && !refreshed) return null
      if (item.kind === 'todo') earlier = { ...earlier, todo: item }
    } else if (item.kind === 'assistant' || item.kind === 'reasoning') {
      const cur = state.items ?? base.items
      let at = cur.length - 1
      while (cur[at]?.kind === 'user') at--
      const shown = cur[at]
      if (shown?.kind !== item.kind || !item.text.startsWith(shown.text)) return null
      const draft = ensureDraft()
      carryItemId(draft.items[at], item)
      draft.items[at] = item
    } else if (item.kind === 'retry') {
      const cur = state.items ?? base.items
      if (cur[cur.length - 1]?.kind !== 'retry') return null
      const draft = ensureDraft()
      applyLiveInPlace(draft.items, item, draft.idx, seqId)
    } else if (item.kind === 'tool' || item.kind === 'todo' || item.kind === 'compaction') {
      const draft = ensureDraft()
      applyLiveInPlace(draft.items, item, draft.idx, seqId)
    } else return null
  }
  if (state.idx) state.idx.owner = null
  const turnSubagents = mergeTurnSubagentsSnapshot(base.turnSubagents, page.turnSubagents, 'page')
  let items = state.items ?? base.items
  if (pending) {
    const hidden = new Set(pending)
    items = items.filter((item) => item.kind !== 'tool' || !hidden.has(item.callId))
  }
  return {
    items,
    hasOlder: base.hasOlder,
    startCursor: from,
    endCursor: end,
    earlier,
    ...(turnSubagents ? { turnSubagents } : {}),
    ...leadingTurnOf(base),
    ...(refreshed ? { leadingTurnPrefix: refreshed } : {}),
    gap: false,
  }
}

export async function refreshTail(from: {
  ask: Ask
  current: () => TimelineTailState | undefined
  events: () => readonly TimelineTailEvent[]
  stale: () => boolean
  keepUnconfirmed: (shown: Item[], record: Item[]) => Item[]
}): Promise<{ timeline: TimelineTailState; payload: Json } | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const kept = from.current()
    if (!kept?.endCursor || !kept.startCursor || kept.gap) break
    const payload = await from.ask({
      direction: 'after',
      cursor: kept.endCursor,
      limit: MOST_ROWS,
      ...(kept.leadingTurnPrefix?.runningCallIds ? { leadingTurnCursor: kept.startCursor } : {}),
    })
    if (from.stale()) return null
    const now = from.current()
    if (
      kept.leadingTurnPrefix?.runningCallIds &&
      now?.startCursor?.epoch === kept.startCursor.epoch &&
      now.startCursor.seq < kept.startCursor.seq
    )
      continue
    const base = now && same(now.endCursor, kept.endCursor) ? now : kept
    const joined = now && same(now.startCursor, kept.startCursor) ? joinSince(base, payload) : null
    if (now && joined) {
      const { epoch, seq } = joined.endCursor!
      const later = from.events().filter((e) => e.epoch === epoch && e.seq > seq)
      const items = applyLiveBatch(
        from.keepUnconfirmed(now.items, joined.items),
        later.map((e) => e.item),
      )
      const last = later[later.length - 1]
      const turnSubagents = mergeTurnSubagentsSnapshot(now.turnSubagents, joined.turnSubagents, 'page')
      return {
        timeline: {
          ...joined,
          items,
          endCursor: last ? { epoch, seq: last.seq } : joined.endCursor,
          ...(turnSubagents ? { turnSubagents } : {}),
        },
        payload,
      }
    }
    break
  }
  const shown = from.current()?.items.length ?? 0
  const payload = await from.ask({ direction: 'tail', limit: Math.min(MOST_ROWS, Math.max(FIRST_ROWS, shown)) })
  if (from.stale()) return null
  const page = pageOf(payload)
  const now = from.current() ?? { items: [] }
  const current = now.gap ? { ...now, endCursor: undefined } : now
  const merged = mergeTimelineTail(current, page, from.events(), from.keepUnconfirmed)
  const retained = merged.items === now.items
  return {
    timeline: {
      items: merged.items,
      hasOlder: merged.hasOlder ?? (retained ? now.hasOlder || page.hasOlder : page.hasOlder),
      startCursor: merged.startCursor ?? (retained ? now.startCursor : page.startCursor),
      endCursor: merged.endCursor,
      earlier: page.earlier,
      ...(merged.turnSubagents ? { turnSubagents: merged.turnSubagents } : {}),
      ...leadingTurnOf(merged),
      gap: false,
    },
    payload,
  }
}

export const olderAsk = (timeline: TimelineTailState): Json => ({
  direction: 'before',
  cursor: timeline.startCursor,
  limit: OLDER_ROWS,
})

export function withOlder(
  current: TimelineTailState,
  asked: TimelineTailState,
  payload: Json,
): Pick<
  TimelineTailState,
  'items' | 'hasOlder' | 'startCursor' | 'turnSubagents' | 'leadingTurnKey' | 'leadingTurnPrefix'
> | null {
  if (payload.reset === true || !same(current.startCursor, asked.startCursor)) return null
  const page = pageOf(payload)
  const calls = new Set(page.items.flatMap((i) => (i.kind === 'tool' && i.callId ? [i.callId] : [])))
  const rest = calls.size ? current.items.filter((i) => i.kind !== 'tool' || !calls.has(i.callId)) : current.items
  const usedIds = new Set<string>()
  for (let i = 0; i < rest.length; i++) {
    const id = itemStableIds.get(rest[i])
    if (id) usedIds.add(id)
  }
  for (let i = 0; i < page.items.length; i++) {
    const id = itemStableIds.get(page.items[i])
    if (id && usedIds.has(id)) itemStableIds.set(page.items[i], `i:${nextStableItemId++}`)
  }
  const turnSubagents = mergeTurnSubagentsSnapshot(current.turnSubagents, page.turnSubagents, 'older')
  return {
    items: settled([...page.items, ...rest]),
    hasOlder: page.hasOlder,
    startCursor: page.startCursor ?? current.startCursor,
    ...(turnSubagents ? { turnSubagents } : {}),
    leadingTurnKey: page.leadingTurnKey,
    leadingTurnPrefix: page.leadingTurnPrefix,
  }
}
