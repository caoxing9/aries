import { editCountsOf } from './diff'
import { t, tf } from './i18n'
import { orchestrationToolAction } from './orchTool'
import { tookLabel } from './text'
import {
  type Item,
  type OrchestrationDeliveryWorker,
  parseOrchestrationDelivery,
  stableItemId,
  visibleInlineTodos,
} from './timeline'

type Tool = Extract<Item, { kind: 'tool' }>

export const TIME_GAP_MS = 5 * 60 * 1000

export type TurnDurationPlacement = 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right' | 'off'

export const TURN_DURATION_PLACEMENTS = ['bottom-left', 'bottom-right', 'top-left', 'top-right', 'off'] as const

export const TRIVIAL_TURN_SECS = 5

export const isTopTurnDuration = (p: TurnDurationPlacement): boolean => p === 'top-left' || p === 'top-right'
export const isBottomTurnDuration = (p: TurnDurationPlacement): boolean => p === 'bottom-left' || p === 'bottom-right'

export interface TurnMeta {
  id: string
  start: number
  body: number
  end: number
  reply?: number
  live: boolean
  took?: number
  steps: number
  hasWork: boolean
}

export function isTrivialTurn(meta: TurnMeta): boolean {
  return !meta.live && !meta.hasWork && (meta.took === undefined || meta.took < TRIVIAL_TURN_SECS)
}

export interface Group {
  start: number
  end: number
  id: string
  live: boolean
  open: boolean
  dockedSubagents?: boolean
}

export type Row =
  | { kind: 'time'; at: string; id: string }
  | {
      kind: 'item'
      index: number
      grouped: boolean
      orchNested?: boolean
      turnEnd: boolean
      turnMeta?: TurnMeta
      key?: string
    }
  | {
      kind: 'thought'
      start: number
      end: number
      id: string
      open: boolean
      live?: boolean
    }
  | { kind: 'turn-meta'; meta: TurnMeta; position: 'top' | 'bottom' }
  | { kind: 'group'; group: Group; orchNested?: boolean }
  | { kind: 'work'; group: Group }
  | {
      kind: 'orch'
      start: number
      end: number
      id: string
      live: boolean
      open: boolean
      workerCount: number
      problemCount: number
      deliveries: number[]
    }
  | {
      kind: 'subagents'
      id: string
      indices: number[]
      open: boolean
    }
  | { kind: 'changes'; start: number; end: number; id: string }
  | { kind: 'made'; start: number; end: number; id: string }
  | { kind: 'artifacts'; start: number; end: number; id: string }
  | { kind: 'live' }

export function rowKey(row: Row): string {
  switch (row.kind) {
    case 'time':
      return `t:${row.id}`
    case 'item':
      return row.key ?? String(row.index)
    case 'thought':
      return row.id
    case 'turn-meta':
      return `${row.position}:${row.meta.id}`
    case 'group':
      return `g:${row.group.id}`
    case 'work':
      return row.group.id
    case 'orch':
      return `o:${row.id}`
    case 'subagents':
      return `sa:${row.id}`
    case 'changes':
      return `c:${row.id}`
    case 'made':
      return `m:${row.id}`
    case 'artifacts':
      return `a:${row.id}`
    case 'live':
      return 'live'
  }
}

export type ToolDisplay = 'quiet' | 'stream'

export interface FoldOptions {
  dockedTodos?: boolean
  dockedSubagents?: boolean
  turnDuration?: TurnDurationPlacement
  settling?: boolean
}

const GROUP_MIN = 3

const isTool = (i: Item | undefined): i is Tool => i?.kind === 'tool'
const statusOf = (i: Item): string => (i.kind === 'tool' ? i.status : '')

const isHumanTurnStart = (i: Item | undefined): i is Extract<Item, { kind: 'user' }> =>
  i?.kind === 'user' && i.source !== 'orchestration' && i.source !== 'peer' && i.source !== 'limit'
const isOrchDelivery = (i: Item | undefined): i is Extract<Item, { kind: 'user' }> =>
  i?.kind === 'user' && i.source === 'orchestration'
const isInjectedUserItem = (i: Item | undefined): i is Extract<Item, { kind: 'user' }> =>
  i?.kind === 'user' && (i.source === 'orchestration' || i.source === 'peer' || i.source === 'limit')

export interface OrchRunSummary {
  workers: OrchestrationDeliveryWorker[]
  phases: { id: string; label: string; workers: OrchestrationDeliveryWorker[] }[]
  completedCount: number
  problemCount: number
  interruptedCount: number
  recoveredInterruptedCount: number
  unrecoveredInterruptedCount: number
  failedCount: number
}

const orchSummaryCache = new WeakMap<Item, { run: Item[]; summary: OrchRunSummary }>()

function sameTurnItems(cachedItems: Item[], items: Item[], start: number, end: number): boolean {
  const len = end - start
  if (cachedItems.length !== len) return false
  for (let i = 0; i < len; i++) {
    if (cachedItems[i] !== items[start + i]) return false
  }
  return true
}

export function summarizeOrchRun(items: Item[], start: number, end: number): OrchRunSummary {
  if (start < end) {
    const cached = orchSummaryCache.get(items[start])
    if (cached && sameTurnItems(cached.run, items, start, end)) return cached.summary
  }
  const workers: OrchestrationDeliveryWorker[] = []
  const seenKey = new Map<string, number>()
  const earlierInterruptedIds = new Set<string>()
  for (let i = start; i < end; i++) {
    const it = items[i]
    if (!isOrchDelivery(it)) continue
    for (const w of parseOrchestrationDelivery(it)) {
      if (w.workerId && w.status === 'interrupted') earlierInterruptedIds.add(w.workerId)
      const key = w.workerId ? `id:${w.workerId}` : `lbl:${w.label}:${w.provider}:${i}`
      const existing = seenKey.get(key)
      if (existing !== undefined) {
        workers[existing] = w
      } else {
        seenKey.set(key, workers.length)
        workers.push(w)
      }
    }
  }
  const phases: { id: string; label: string; workers: OrchestrationDeliveryWorker[] }[] = []
  const byGroup = new Map<string, { id: string; label: string; workers: OrchestrationDeliveryWorker[] }>()
  for (const w of workers) {
    const gid = w.group?.trim()
    if (gid) {
      let ph = byGroup.get(gid)
      if (!ph) {
        const label = gid
          .replace(/[-_]+/g, ' ')
          .trim()
          .replace(/\b([a-z])(\w*)/g, (_, a: string, b: string) => `${a.toUpperCase()}${b}`)
        ph = { id: gid, label: label || gid, workers: [] }
        byGroup.set(gid, ph)
        phases.push(ph)
      }
      ph.workers.push(w)
    } else {
      const prev = phases[phases.length - 1]
      if (prev && prev.id === '__ungrouped__') {
        prev.workers.push(w)
      } else {
        phases.push({ id: '__ungrouped__', label: '', workers: [w] })
      }
    }
  }

  let completedCount = 0
  let interruptedCount = 0
  let recoveredInterruptedCount = 0
  let failedCount = 0

  for (let i = 0; i < workers.length; i++) {
    const w = workers[i]
    if (w.status === 'completed') {
      completedCount++
      if (w.workerId && earlierInterruptedIds.has(w.workerId)) {
        interruptedCount++
        recoveredInterruptedCount++
      }
    } else if (w.status === 'interrupted') {
      interruptedCount++
    } else if (w.status === 'failed') {
      failedCount++
    }
  }

  const unrecoveredInterruptedCount = interruptedCount - recoveredInterruptedCount
  const summary: OrchRunSummary = {
    workers,
    phases,
    completedCount,
    problemCount: unrecoveredInterruptedCount + failedCount,
    interruptedCount,
    recoveredInterruptedCount,
    unrecoveredInterruptedCount,
    failedCount,
  }
  if (start < end) {
    orchSummaryCache.set(items[start], { run: items.slice(start, end), summary })
  }
  return summary
}

interface CachedTurn {
  start: number
  end: number
  isLast: boolean
  settling: boolean
  items: Item[]
  todoSig: string
  hasRunningTool: boolean
  running: boolean
  choices: [string, boolean | undefined][]
  leadAt?: string
  leadMs?: number
  maxMs?: number
  rows: Row[]
}

const turnFoldCache = new WeakMap<Item, Map<string, CachedTurn>>()

function choicesMatch(cached: CachedTurn, choice: Record<string, boolean>): boolean {
  const list = cached.choices
  for (let i = 0; i < list.length; i++) {
    if (choice[list[i][0]] !== list[i][1]) return false
  }
  return true
}

function cloneRow(r: Row): Row {
  if (r.kind === 'group' || r.kind === 'work') return { ...r, group: { ...r.group } }
  if (r.kind === 'turn-meta') return { ...r, meta: { ...r.meta } }
  if (r.kind === 'item') return r.turnMeta ? { ...r, turnMeta: { ...r.turnMeta } } : { ...r }
  if (r.kind === 'orch') return { ...r, deliveries: r.deliveries.slice() }
  return { ...r }
}

function timeRowId(leadItem: Item | undefined, start: number, at: string): string {
  const leadId = stableItemId(leadItem)
  if (leadId) return leadId
  if (leadItem?.kind === 'user' && leadItem.messageId) return leadItem.messageId
  return `${start}:${at}`
}

function makeItemRow(items: Item[], index: number, grouped: boolean, turnEnd: boolean): Extract<Row, { kind: 'item' }> {
  const key = stableItemId(items[index])
  return key !== undefined ? { kind: 'item', index, grouped, turnEnd, key } : { kind: 'item', index, grouped, turnEnd }
}

export function foldAs(
  items: Item[],
  running: boolean,
  choice: Record<string, boolean>,
  display: ToolDisplay,
  options?: FoldOptions,
): Row[] {
  const rows: Row[] = []
  let hasAnyTodo = false
  for (let i = 0; i < items.length; i++) {
    if (items[i].kind === 'todo') {
      hasAnyTodo = true
      break
    }
  }
  const inlineTodos = hasAnyTodo ? visibleInlineTodos(items, options?.dockedTodos === true) : null
  const dockedSubagents = options?.dockedSubagents === true
  const hiddenTodo = inlineTodos
    ? (idx: number): boolean => items[idx]?.kind === 'todo' && !inlineTodos.has(idx)
    : () => false
  const hiddenItem = dockedSubagents
    ? (idx: number): boolean => hiddenTodo(idx) || isDockedSubagentTool(items[idx])
    : hiddenTodo
  const placement: TurnDurationPlacement = options?.turnDuration ?? 'bottom-left'
  const settling = options?.settling === true
  const modeKey = `${display}|${placement}|${dockedSubagents ? 1 : 0}`
  let start = 0
  let prevActivityMs: number | undefined
  while (start < items.length) {
    let end = start + 1
    while (end < items.length && !isHumanTurnStart(items[end])) end++
    const isLast = end === items.length
    const turnSettling = isLast && settling
    const leadItem = items[start]
    let todoSig = ''
    if (inlineTodos) {
      for (let i = start; i < end; i++) {
        if (hiddenTodo(i)) todoSig += todoSig ? `,${i - start}` : String(i - start)
      }
    }
    const byMode = turnFoldCache.get(leadItem)
    const cached = byMode?.get(modeKey)
    if (
      cached &&
      cached.start === start &&
      cached.end === end &&
      cached.isLast === isLast &&
      cached.settling === turnSettling &&
      cached.todoSig === todoSig &&
      (cached.hasRunningTool || isLast ? cached.running === running : true) &&
      sameTurnItems(cached.items, items, start, end) &&
      choicesMatch(cached, choice)
    ) {
      if (cached.leadAt && cached.leadMs !== undefined) {
        const show =
          prevActivityMs === undefined ||
          !sameDay(prevActivityMs, cached.leadMs) ||
          cached.leadMs - prevActivityMs >= TIME_GAP_MS
        if (show) {
          rows.push({ kind: 'time', at: cached.leadAt, id: timeRowId(leadItem, start, cached.leadAt) })
        }
      }
      for (let r = 0; r < cached.rows.length; r++) rows.push(cloneRow(cached.rows[r]))
      if (cached.maxMs !== undefined && (prevActivityMs === undefined || cached.maxMs > prevActivityMs)) {
        prevActivityMs = cached.maxMs
      }
      start = end
      continue
    }

    let leadAt: string | undefined
    let leadMs: number | undefined
    let maxMs: number | undefined
    let hasRunningTool = false
    for (let i = start; i < end; i++) {
      const it = items[i]
      if (it.kind === 'tool' && it.status === 'running') hasRunningTool = true
      const at = atOf(it)
      const ms = msOf(at)
      if (ms !== undefined) {
        if (leadMs === undefined && at) {
          leadAt = at
          leadMs = ms
        }
        if (maxMs === undefined || ms > maxMs) maxMs = ms
      }
    }
    if (leadAt && leadMs !== undefined) {
      const show =
        prevActivityMs === undefined || !sameDay(prevActivityMs, leadMs) || leadMs - prevActivityMs >= TIME_GAP_MS
      if (show) {
        rows.push({ kind: 'time', at: leadAt, id: timeRowId(leadItem, start, leadAt) })
      }
    }

    const shouldCache = !isLast || !running
    if (shouldCache) {
      const recorded: [string, boolean | undefined][] = []
      const readChoice = (id: string): boolean | undefined => {
        const val = choice[id]
        recorded.push([id, val])
        return val
      }
      const turnRows: Row[] = []
      turn(items, start, end, running, settling, readChoice, display, hiddenItem, dockedSubagents, placement, turnRows)
      for (let r = 0; r < turnRows.length; r++) rows.push(cloneRow(turnRows[r]))
      let modeMap = byMode
      if (!modeMap) {
        modeMap = new Map()
        turnFoldCache.set(leadItem, modeMap)
      }
      modeMap.set(modeKey, {
        start,
        end,
        isLast,
        settling: turnSettling,
        items: items.slice(start, end),
        todoSig,
        hasRunningTool,
        running,
        choices: recorded,
        leadAt,
        leadMs,
        maxMs,
        rows: turnRows,
      })
    } else {
      const readChoice = (id: string): boolean | undefined => choice[id]
      turn(items, start, end, running, settling, readChoice, display, hiddenItem, dockedSubagents, placement, rows)
    }

    if (maxMs !== undefined && (prevActivityMs === undefined || maxMs > prevActivityMs)) prevActivityMs = maxMs
    start = end
  }

  let usedKeys: Set<string> | null = null
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    if (r.kind !== 'item' || r.key === undefined) continue
    if (!usedKeys) usedKeys = new Set()
    if (usedKeys.has(r.key)) {
      const disambiguated = `${r.key}@${r.index}`
      r.key = disambiguated
      usedKeys.add(disambiguated)
    } else {
      usedKeys.add(r.key)
    }
  }
  return rows
}

function stableTurnKey(prefix: string, items: Item[], start: number): string {
  const lead = items[start]
  const stableId = stableItemId(lead)
  if (stableId) return `${prefix}:${stableId}`
  if (lead?.kind === 'user' && lead.messageId) return `${prefix}:${lead.messageId}`
  if (lead?.kind === 'user' && lead.at) return `${prefix}:${lead.at}:${start}`
  return `${prefix}:#${start}`
}

export function lastTurnStart(items: Item[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (isHumanTurnStart(items[i])) return i
  }
  return 0
}

export function liveTurnKey(items: Item[], start: number): string {
  return isHumanTurnStart(items[start]) ? stableTurnKey('tm', items, start) : 'tm:mid'
}

export function turnHumanStartedAt(items: Item[], start: number): number | undefined {
  const lead = items[start]
  return isHumanTurnStart(lead) ? msOf(lead.at) : undefined
}

export function turnStartedAt(items: Item[], start: number, end: number): number | undefined {
  const human = turnHumanStartedAt(items, start)
  if (human !== undefined) return human
  let earliest: number | undefined
  for (let i = Math.max(0, start); i < Math.min(items.length, end); i++) {
    const ms = msOf(atOf(items[i]))
    if (ms !== undefined && (earliest === undefined || ms < earliest)) earliest = ms
  }
  return earliest
}

const liveStartByScope = new Map<string, { key: string; runHint?: string; startedAt: number }>()

function setLiveStart(scope: string, entry: { key: string; runHint?: string; startedAt: number }): void {
  if (!liveStartByScope.has(scope) && liveStartByScope.size >= 64) {
    const oldest = liveStartByScope.keys().next().value
    if (oldest !== undefined) liveStartByScope.delete(oldest)
  }
  liveStartByScope.set(scope, entry)
}

export function clearLiveTurnStart(scope: string): void {
  liveStartByScope.delete(scope)
}

export function resolveLiveTurnStart(
  scope: string,
  turnKey: string,
  humanAtMs: number | undefined,
  fallbackAtMs: number | undefined,
  now = Date.now(),
  runHint?: string,
): number {
  const prev = liveStartByScope.get(scope)
  if (humanAtMs !== undefined && Number.isFinite(humanAtMs)) {
    if (!prev || prev.key !== turnKey || prev.runHint !== runHint || prev.startedAt !== humanAtMs) {
      setLiveStart(scope, { key: turnKey, runHint, startedAt: humanAtMs })
    }
    return humanAtMs
  }
  const seen = fallbackAtMs !== undefined && Number.isFinite(fallbackAtMs) && fallbackAtMs <= now ? fallbackAtMs : now
  const sent = turnKey === 'tm:mid' && runHint ? (msOf(runHint) ?? NaN) : NaN
  const candidate = sent <= seen ? sent : seen
  const sameRun =
    !!prev && prev.runHint === runHint && (prev.key === turnKey || turnKey === 'tm:mid' || prev.key === 'tm:mid')
  const startedAt = sameRun ? Math.min(prev.startedAt, candidate) : candidate
  if (!prev || prev.key !== turnKey || prev.runHint !== runHint || prev.startedAt !== startedAt) {
    setLiveStart(scope, { key: turnKey, runHint, startedAt })
  }
  return startedAt
}

function hasBlockingWorkAfter(items: Item[], from: number, to: number, dockedSubagents = false): boolean {
  for (let i = from; i < to; i++) {
    const it = items[i]
    if (dockedSubagents && isDockedSubagentTool(it)) continue
    if (work(it) && !isCompletedOrchSettleTool(it)) return true
  }
  return false
}

function turn(
  items: Item[],
  start: number,
  end: number,
  running: boolean,
  settling: boolean,
  readChoice: (id: string) => boolean | undefined,
  display: ToolDisplay,
  hiddenItem: (idx: number) => boolean,
  dockedSubagents: boolean,
  placement: TurnDurationPlacement,
  rows: Row[],
): void {
  let body = start
  const hasHumanLead = isHumanTurnStart(items[start])
  if (hasHumanLead) {
    rows.push(makeItemRow(items, start, false, false))
    body++
  }
  const live = running && end === items.length
  const settlingTurn = !live && settling && end === items.length
  const took = live ? undefined : turnDuration(items, start, end)

  const deliveries: number[] = []
  const nativeSubagents: number[] = []
  let hasRunningNativeSubagent = false
  const thoughts: number[] = []
  let lastInjected = -1
  let steps = 0
  let broke = false
  for (let i = body; i < end; i++) {
    const it = items[i]
    if (isOrchDelivery(it)) {
      deliveries.push(i)
      lastInjected = i
    } else if (isInjectedUserItem(it)) {
      lastInjected = i
    } else if (it.kind === 'reasoning' && it.text.trim()) {
      thoughts.push(i)
    } else if (it.kind === 'tool') {
      if (dockedSubagents && it.detailType === 'sub_agent') {
        nativeSubagents.push(i)
        if (it.status === 'running') hasRunningNativeSubagent = true
      }
      if (!dockedSubagents || !isDockedSubagentTool(it)) steps++
      if (!live && it.status === 'canceled') broke = true
    } else if (!live && it.kind === 'error') {
      broke = true
    }
  }
  const replyFloor = lastInjected >= 0 ? lastInjected + 1 : body
  let finalReply: number | undefined
  for (let i = end - 1; i >= replyFloor; i--) {
    if (items[i].kind === 'assistant') {
      if (!hasBlockingWorkAfter(items, i + 1, end, dockedSubagents)) finalReply = i
      break
    }
  }
  const hasWork = steps > 0 || thoughts.length > 0 || (!dockedSubagents && deliveries.length > 0)
  const meta: TurnMeta = {
    id: stableTurnKey('tm', items, start),
    start,
    body,
    end,
    ...(finalReply !== undefined ? { reply: finalReply } : {}),
    live,
    ...(took !== undefined ? { took } : {}),
    steps,
    hasWork,
  }

  const topPlacement = isTopTurnDuration(placement)
  const hasTurnResponse = body < end || live
  if (topPlacement && hasTurnResponse && (live || (hasHumanLead ? took !== undefined || hasWork : steps > 0))) {
    rows.push({ kind: 'turn-meta', meta, position: 'top' })
  }

  const turnRowsStart = rows.length
  const attachBottomMeta = () => {
    if (topPlacement) return
    if (meta.reply !== undefined) {
      for (let i = rows.length - 1; i >= turnRowsStart; i--) {
        const r = rows[i]
        if (r.kind === 'item' && r.index === meta.reply) {
          r.turnMeta = meta
          return
        }
      }
    }
    if (!live && isBottomTurnDuration(placement) && hasHumanLead && (took !== undefined || steps > 0)) {
      rows.push({ kind: 'turn-meta', meta, position: 'bottom' })
    }
  }

  const emitCompletedNativeSubagents = () => {
    if (!dockedSubagents || live || hasRunningNativeSubagent || nativeSubagents.length === 0) return
    const subId = stableTurnKey('sub', items, start)
    rows.push({ kind: 'subagents', id: subId, indices: nativeSubagents, open: readChoice(subId) ?? false })
  }

  if (deliveries.length > 0) {
    const orchEnd = !live && finalReply !== undefined ? finalReply : end
    const summary = summarizeOrchRun(items, body, orchEnd)
    const lead = items[start]
    const firstDel = items[deliveries[0]]
    const leadId = lead?.kind === 'user' ? stableItemId(lead) : undefined
    const firstDelId = stableItemId(firstDel)
    const bodyId = stableItemId(items[body])
    const id = leadId
      ? `orch:${leadId}`
      : lead?.kind === 'user' && lead.messageId
        ? `orch:${lead.messageId}`
        : firstDelId
          ? `orch:${firstDelId}`
          : firstDel?.kind === 'user' && firstDel.messageId
            ? `orch:${firstDel.messageId}`
            : bodyId
              ? `orch:${bodyId}`
              : `orch:#${body}`
    if (dockedSubagents) {
      const hiddenWithDelivery = (idx: number): boolean => hiddenItem(idx) || isOrchDelivery(items[idx])
      if (live) {
        if (display === 'quiet') {
          quietRange(items, body, end, running, readChoice, hiddenWithDelivery, true, rows)
        } else {
          foldRange(items, body, end, running, readChoice, hiddenWithDelivery, true, rows)
        }
        attachBottomMeta()
        return
      }
      if (finalReply !== undefined) {
        if (display === 'quiet') {
          quietRange(items, body, finalReply, running, readChoice, hiddenWithDelivery, true, rows)
        } else {
          foldRange(items, body, finalReply, running, readChoice, hiddenWithDelivery, true, rows)
        }
        rows.push(makeItemRow(items, finalReply, false, true))
        if (display === 'quiet') {
          quietRange(items, finalReply + 1, end, running, readChoice, hiddenWithDelivery, true, rows)
        } else {
          foldRange(items, finalReply + 1, end, running, readChoice, hiddenWithDelivery, true, rows)
        }
      } else if (display === 'quiet') {
        quietRange(items, body, end, running, readChoice, hiddenWithDelivery, true, rows)
      } else {
        foldRange(items, body, end, running, readChoice, hiddenWithDelivery, true, rows)
      }
      rows.push({
        kind: 'orch',
        start: body,
        end: orchEnd,
        id,
        live: false,
        open: readChoice(id) ?? false,
        workerCount: summary.workers.length,
        problemCount: summary.problemCount,
        deliveries,
      })
      emitCompletedNativeSubagents()
      attachBottomMeta()
      if (!settlingTurn) cards(items, body, end, rows)
      return
    }
    const defaultOpen = live || finalReply === undefined
    const open = readChoice(id) ?? defaultOpen
    rows.push({
      kind: 'orch',
      start: body,
      end: orchEnd,
      id,
      live,
      open,
      workerCount: summary.workers.length,
      problemCount: summary.problemCount,
      deliveries,
    })
    if (open) {
      const before = rows.length
      if (display === 'quiet') {
        quietRange(items, body, orchEnd, running, readChoice, hiddenItem, false, rows)
      } else {
        foldRange(items, body, orchEnd, running, readChoice, hiddenItem, false, rows)
      }
      for (let i = before; i < rows.length; i++) {
        const r = rows[i]
        if (r.kind === 'item') {
          r.orchNested = true
          r.turnEnd = false
        } else if (r.kind === 'group') {
          r.orchNested = true
        }
      }
    } else {
      for (let i = body; i < orchEnd; i++) {
        const k = items[i].kind
        if (
          k === 'error' ||
          k === 'notice' ||
          k === 'compaction' ||
          k === 'handoff' ||
          (k === 'todo' && !hiddenItem(i))
        ) {
          rows.push(makeItemRow(items, i, false, false))
        }
      }
    }
    if (!live && finalReply !== undefined) {
      rows.push(makeItemRow(items, finalReply, false, true))
      if (display === 'quiet') {
        quietRange(items, finalReply + 1, end, running, readChoice, hiddenItem, false, rows)
      } else {
        foldRange(items, finalReply + 1, end, running, readChoice, hiddenItem, false, rows)
      }
    }
    attachBottomMeta()
    if (!live && !settlingTurn) cards(items, body, end, rows)
    return
  }

  if (display === 'quiet') {
    const before = rows.length
    quietRange(items, body, end, running, readChoice, hiddenItem, dockedSubagents, rows)
    let hasDisclosure = false
    for (let k = before; k < rows.length; k++) {
      const kind = rows[k].kind
      if (kind === 'group' || kind === 'thought') {
        hasDisclosure = true
        break
      }
    }
    if (!hasDisclosure && thoughts.length > 0) {
      const id = stableTurnKey('th', items, start)
      const open = readChoice(id) ?? false
      const extra: Row[] = [{ kind: 'thought', start: body, end, id, open, ...(live ? { live } : {}) }]
      if (open) for (const index of thoughts) extra.push(makeItemRow(items, index, true, false))
      let at = rows.length
      for (let k = before; k < rows.length; k++) {
        const r = rows[k]
        if (r.kind === 'item' && r.index > thoughts[0]) {
          at = k
          break
        }
      }
      rows.splice(at, 0, ...extra)
    }
    emitCompletedNativeSubagents()
    attachBottomMeta()
    if (!live && !settlingTurn) cards(items, body, end, rows)
    return
  }

  const workEnd = finalReply ?? end
  let first = -1
  for (let i = body; i < workEnd; i++) {
    if (work(items[i]) && !hiddenItem(i)) {
      first = i
      break
    }
  }
  if (first < 0) {
    foldRange(items, body, end, running, readChoice, hiddenItem, dockedSubagents, rows)
    emitCompletedNativeSubagents()
    attachBottomMeta()
    return
  }
  const firstItem = items[first]
  const firstId = stableItemId(firstItem)
  const id =
    firstItem.kind === 'tool' && firstItem.callId ? `w:${firstItem.callId}` : firstId ? `w:${firstId}` : `w:#${first}`
  if (live || settlingTurn || broke) {
    foldRange(items, body, end, running, readChoice, hiddenItem, dockedSubagents, rows)
  } else {
    const open = readChoice(id) ?? false
    rows.push({
      kind: 'work',
      group: { start: body, end: workEnd, id, live, open, ...(dockedSubagents ? { dockedSubagents: true } : {}) },
    })
    if (open) {
      for (let index = body; index < workEnd; index++) {
        if (!hiddenItem(index)) rows.push(makeItemRow(items, index, true, false))
      }
    } else {
      for (let i = body; i < workEnd; i++) {
        const k = items[i].kind
        if (
          k === 'error' ||
          k === 'notice' ||
          k === 'compaction' ||
          k === 'retry' ||
          k === 'handoff' ||
          (k === 'todo' && !hiddenItem(i))
        )
          rows.push(makeItemRow(items, i, false, false))
      }
    }
    if (finalReply !== undefined) {
      rows.push(makeItemRow(items, finalReply, false, turnEnd(items, finalReply, hiddenItem)))
      foldRange(items, finalReply + 1, end, running, readChoice, hiddenItem, dockedSubagents, rows)
    }
  }
  emitCompletedNativeSubagents()
  attachBottomMeta()
  if (!live && !settlingTurn) cards(items, body, end, rows)
}

const work = (i: Item | undefined) => i?.kind === 'tool' || i?.kind === 'reasoning'
const isSubAgentTool = (i: Item | undefined) =>
  i?.kind === 'tool' && (i.detailType === 'sub_agent' || i.detailType === 'workflow')

const ORCH_QUIET_ACTIONS = new Set([
  'targets',
  'route',
  'status',
  'read',
  'diff',
  'artifacts',
  'cleanup',
  'cancel',
  'board',
  'board_list',
  'board_read',
  'board_publish',
  'board_update',
  'board_delete',
])
const ORCH_SETTLE_ACTIONS = new Set(['apply', 'cleanup'])
const ORCH_SHELL_CMD_RE =
  /(?:^|&&|\|\||[;\n])\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)*(?:"[^"\n]*\/aries(?:-service)?"|'[^'\n]*\/aries(?:-service)?'|(?:[^\s"'`;&|]*\/)?aries(?:-service)?)\s+(?:delegate|worker\s+wait)(?:\s|$)/
const ORCH_SETTLE_SHELL_RE =
  /(?:^|&&|\|\||[;\n])\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)*(?:"[^"\n]*\/aries(?:-service)?"|'[^'\n]*\/aries(?:-service)?'|(?:[^\s"'`;&|]*\/)?aries(?:-service)?)\s+worker\s+(?:apply|cleanup)(?:\s|$)/

const ARIES_ORCH_MCP_NAME_RE = /^(?:mcp tool\s+)?(?:[\w.:/-]+(?:__|[./:]))?aries[_-]orch$/i
const LEGACY_AGY_ORCH_MCP_NAME_RE = /^mcp tool\s+aries[_-]orch$/i

function isAriesOrchMcpTool(item: Tool): boolean {
  const name = item.name.trim()
  if (item.detailType === 'shell' || item.detail.type === 'shell') {
    return LEGACY_AGY_ORCH_MCP_NAME_RE.test(name)
  }
  if (item.detailType !== 'unknown' && item.detailType !== '') return false
  return ARIES_ORCH_MCP_NAME_RE.test(name)
}

function shellCommandOf(item: Tool): string {
  return typeof item.detail.command === 'string' && item.detail.command ? item.detail.command : item.summary
}

export function isOrchestrationTool(item: Item): boolean {
  if (item.kind !== 'tool') return false
  if (isAriesOrchMcpTool(item)) {
    const action = orchestrationToolAction(item.detail)
    return action === undefined || !ORCH_QUIET_ACTIONS.has(action)
  }
  if (item.detailType === 'shell' || item.detail.type === 'shell') {
    return ORCH_SHELL_CMD_RE.test(shellCommandOf(item))
  }
  return false
}

function isCompletedOrchSettleTool(item: Item): boolean {
  if (item.kind !== 'tool' || item.status !== 'completed') return false
  if (isAriesOrchMcpTool(item)) {
    const action = orchestrationToolAction(item.detail)
    return action !== undefined && ORCH_SETTLE_ACTIONS.has(action)
  }
  if (item.detailType === 'shell' || item.detail.type === 'shell') {
    return ORCH_SETTLE_SHELL_RE.test(shellCommandOf(item))
  }
  return false
}

export const isDockedSubagentTool = (i: Item | undefined): boolean =>
  i?.kind === 'tool' && (i.detailType === 'sub_agent' || (i.status !== 'failed' && isOrchestrationTool(i)))

const isSurfacedTool = (i: Item | undefined) => isSubAgentTool(i) || (i !== undefined && isOrchestrationTool(i))

type CardKind = 'changes' | 'made' | 'artifacts'

interface TurnCardCache {
  run: Item[]
  callId?: string
  kinds: CardKind[]
  madeFiles: string[]
  workChanges: FileChange[]
  artifacts: ArtifactItem[]
}

const turnCards = new WeakMap<Item, TurnCardCache>()

function getTurnCardCache(items: Item[], start: number, end: number): TurnCardCache {
  const key = items[start]
  let cached = turnCards.get(key)
  if (!cached || !sameTurnItems(cached.run, items, start, end)) {
    const run = start === 0 && end === items.length ? items.slice() : items.slice(start, end)
    let callId: string | undefined
    for (let i = 0; i < run.length; i++) {
      const x = run[i]
      if (isTool(x) && x.callId) {
        callId = x.callId
        break
      }
    }
    const madeFiles = computeMade(run, 0, run.length)
    const filteredChanges = changesExceptMade(run, 0, run.length, madeFiles)
    const arts = computeArtifacts(run, 0, run.length)
    const kinds: CardKind[] = []
    if (filteredChanges.length) kinds.push('changes')
    if (madeFiles.length) kinds.push('made')
    if (arts.length) kinds.push('artifacts')
    cached = { run, callId, kinds, madeFiles, workChanges: filteredChanges, artifacts: arts }
    turnCards.set(key, cached)
  }
  return cached
}

function cards(items: Item[], start: number, end: number, rows: Row[]): void {
  if (start === end) return
  const cached = getTurnCardCache(items, start, end)
  const startId = stableItemId(items[start])
  const id = cached.callId ? `w:${cached.callId}` : startId ? `w:${startId}` : `w:#${start}`
  for (let i = 0; i < cached.kinds.length; i++) rows.push({ kind: cached.kinds[i], start, end, id })
}

function quietRange(
  items: Item[],
  from: number,
  to: number,
  running: boolean,
  readChoice: (id: string) => boolean | undefined,
  hiddenItem: (idx: number) => boolean,
  dockedSubagents: boolean,
  rows: Row[],
): void {
  let i = from
  const surfaced = (idx: number) => !hiddenItem(idx) && isSurfacedTool(items[idx])
  const quietRun = (idx: number) => hiddenItem(idx) || (work(items[idx]) && !surfaced(idx))
  while (i < to) {
    if (!quietRun(i)) {
      rows.push(makeItemRow(items, i, false, turnEnd(items, i, hiddenItem)))
      i++
      continue
    }
    let end = i
    let hasTool = false
    let hasReasoning = false
    let hasRunning = false
    let firstCallId: string | undefined
    while (end < to && quietRun(end)) {
      const it = items[end]
      if (!hiddenItem(end)) {
        if (isTool(it)) {
          hasTool = true
          if (!firstCallId && it.callId) firstCallId = it.callId
          if (it.status === 'running') hasRunning = true
        } else if (it.kind === 'reasoning') {
          hasReasoning = true
        }
      }
      end++
    }
    if (hasTool) {
      const firstId = stableItemId(items[i])
      const id = firstCallId ?? firstId ?? `#${i}`
      const live = running && (end === items.length || hasRunning)
      const open = readChoice(id) ?? false
      rows.push({
        kind: 'group',
        group: { start: i, end, id, live, open, ...(dockedSubagents ? { dockedSubagents: true } : {}) },
      })
      if (open)
        for (let index = i; index < end; index++) {
          if (!hiddenItem(index)) rows.push(makeItemRow(items, index, true, false))
        }
    } else if (hasReasoning && end < to && surfaced(end)) {
      const firstId = stableItemId(items[i])
      const id = firstId ? `th:${firstId}` : `th:#${i}`
      const open = readChoice(id) ?? false
      const live = running && end === items.length
      rows.push({ kind: 'thought', start: i, end, id, open, ...(live ? { live } : {}) })
      if (open)
        for (let index = i; index < end; index++) {
          if (items[index].kind === 'reasoning') rows.push(makeItemRow(items, index, true, false))
        }
    }
    i = end
  }
}

function foldRange(
  items: Item[],
  from: number,
  to: number,
  running: boolean,
  readChoice: (id: string) => boolean | undefined,
  hiddenItem: (idx: number) => boolean,
  dockedSubagents: boolean,
  rows: Row[],
): void {
  let i = from
  while (i < to) {
    if (hiddenItem(i)) {
      i++
      continue
    }
    let end = i
    let tools = 0
    while (end < to && (isTool(items[end]) || hiddenItem(end))) {
      if (isTool(items[end]) && !hiddenItem(end)) tools++
      end++
    }
    while (end > i && hiddenItem(end - 1)) end--
    if (tools < GROUP_MIN) {
      rows.push(makeItemRow(items, i, false, turnEnd(items, i, hiddenItem)))
      i++
      continue
    }
    let firstCallId: string | undefined
    let hasRunning = false
    for (let k = i; k < end; k++) {
      if (hiddenItem(k)) continue
      const it = items[k]
      if (isTool(it)) {
        if (!firstCallId && it.callId) firstCallId = it.callId
        if (it.status === 'running') hasRunning = true
      }
    }
    const firstId = stableItemId(items[i])
    const id = firstCallId ?? firstId ?? `#${i}`
    const live = running && (end === items.length || hasRunning)
    const open = readChoice(id) ?? false
    rows.push({
      kind: 'group',
      group: { start: i, end, id, live, open, ...(dockedSubagents ? { dockedSubagents: true } : {}) },
    })
    if (open) {
      for (let index = i; index < end; index++) {
        if (!hiddenItem(index)) rows.push(makeItemRow(items, index, true, false))
      }
    } else if (live) {
      for (let index = i; index < end; index++)
        if (!hiddenItem(index) && statusOf(items[index]) === 'running')
          rows.push(makeItemRow(items, index, true, false))
    }
    i = end
  }
}

function turnEnd(items: Item[], i: number, hiddenTodo: (idx: number) => boolean): boolean {
  let nextIdx = i + 1
  while (nextIdx < items.length && hiddenTodo(nextIdx)) nextIdx++
  const next = items[nextIdx]
  return !(next && (next.kind === 'tool' || next.kind === 'reasoning' || next.kind === 'assistant'))
}

export function sameTurnMeta(a?: TurnMeta, b?: TurnMeta): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.id === b.id &&
    a.start === b.start &&
    a.end === b.end &&
    a.reply === b.reply &&
    a.live === b.live &&
    a.took === b.took &&
    a.steps === b.steps &&
    a.hasWork === b.hasWork
  )
}

export function sameSlice(a: readonly Item[], b: readonly Item[], start: number, end: number): boolean {
  if (a === b) return true
  for (let i = start; i < end; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function shortPath(words: string): string {
  if (!(words.startsWith('/') || words.startsWith('~/')) || words.includes(' ')) return words
  return words.replace(/\/+$/, '').split('/').slice(-2).join('/')
}

export function commandShown(command: string): string {
  let rest =
    command
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l) ?? ''
  for (;;) {
    const m = /^cd .*?&&\s*(.*)$/.exec(rest)
    if (!m) return rest
    rest = m[1]
  }
}

export function targetShown(kind: string, summary: string): string {
  return kind === 'shell' ? commandShown(summary) : shortPath(summary)
}

export interface Tally {
  calls: number
  messages: number
  failed: number
  stopped: boolean
}

export function tally(run: Item[]): Tally {
  return {
    calls: run.filter((i) => i.kind === 'tool').length,
    messages: run.filter((i) => i.kind === 'assistant').length,
    failed: summarize(run).failed,
    stopped: run.some((i) => i.kind === 'tool' && i.status === 'canceled'),
  }
}

export interface FileChange {
  path: string
  added: number
  removed: number
}

const field = (detail: Record<string, unknown>, key: string): string | undefined =>
  typeof detail[key] === 'string' ? (detail[key] as string) : undefined

export function linesOf(tool: Tool): [number, number] {
  return editCountsOf(tool.detail, tool.detailType)
}

function computeChanges(run: Item[], start: number, end: number): FileChange[] {
  const out: FileChange[] = []
  const byPath = new Map<string, FileChange>()
  for (let i = start; i < end; i++) {
    const item = run[i]
    if (
      item.kind !== 'tool' ||
      !(item.detailType === 'edit' || item.detailType === 'write') ||
      item.status === 'failed' ||
      item.status === 'canceled'
    )
      continue
    const rawPath = field(item.detail, 'filePath') ?? item.summary
    const path = rawPath.trim() ? rawPath : ''
    if (!path) continue
    const [added, removed] = linesOf(item)
    const had = byPath.get(path)
    if (had) {
      had.added += added
      had.removed += removed
    } else {
      const entry: FileChange = { path, added, removed }
      byPath.set(path, entry)
      out.push(entry)
    }
  }
  return out
}

export function changes(run: Item[]): FileChange[] {
  return computeChanges(run, 0, run.length)
}

export function workChanges(run: Item[]): FileChange[] {
  if (run.length === 0) return []
  const cached = turnCards.get(run[0])
  if (cached && sameTurnItems(cached.run, run, 0, run.length)) return cached.workChanges.slice()
  return changesExceptMade(run, 0, run.length, computeMade(run, 0, run.length))
}

function changesExceptMade(run: Item[], start: number, end: number, files: string[]): FileChange[] {
  const list = computeChanges(run, start, end)
  if (files.length === 0 || list.length === 0) return list
  const fileSet = new Set<string>(files)
  const fileSuffixes = new Set<string>()
  for (let i = 0; i < files.length; i++) {
    const f = files[i]
    for (let pos = f.indexOf('/'); pos >= 0; pos = f.indexOf('/', pos + 1)) {
      fileSuffixes.add(f.slice(pos + 1))
    }
  }
  const out: FileChange[] = []
  for (let i = 0; i < list.length; i++) {
    const c = list[i]
    const p = c.path
    if (fileSet.has(p) || fileSuffixes.has(p)) continue
    let matched = false
    for (let pos = p.indexOf('/'); pos >= 0; pos = p.indexOf('/', pos + 1)) {
      if (fileSet.has(p.slice(pos + 1))) {
        matched = true
        break
      }
    }
    if (!matched) out.push(c)
  }
  return out
}

const MADE_KINDS = new Set(
  'png jpg jpeg gif webp svg heic tiff bmp pdf doc docx rtf pages odt xls xlsx csv numbers ods ppt pptx key odp zip tar gz tgz 7z dmg pkg apk ipa msi mp3 wav m4a aac flac ogg mp4 mov webm mkv html htm ics vcf epub stl 3mf obj step stp glb gltf usdz fbx psd ai sketch fig ttf otf woff2'.split(
    ' ',
  ),
)

export function madeKind(name: string): boolean {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return false
  const stem = name.slice(0, dot)
  if (!stem || stem.endsWith('/')) return false
  return MADE_KINDS.has(name.slice(dot + 1).toLowerCase())
}

const MADE_EXT_RE = new RegExp(
  `\\.(${[...MADE_KINDS].sort((a, b) => b.length - a.length).join('|')})(?![a-z0-9])`,
  'gi',
)

const isUrlDelim = (ch: number): boolean =>
  ch <= 32 || ch === 34 || ch === 39 || ch === 40 || ch === 41 || ch === 60 || ch === 62

const isPathDelim = (ch: number): boolean => isUrlDelim(ch) || ch === 47 || ch === 92 || ch === 96

const isListDelim = (ch: number): boolean =>
  ch === 44 || ch === 59 || ch === 91 || ch === 93 || ch === 123 || ch === 124 || ch === 125

function scanMadeTokens(text: string, into: Map<string, Set<string>>): void {
  if (!text || !text.includes('.')) return
  MADE_EXT_RE.lastIndex = 0
  let m: RegExpExecArray | null
  let cursor = 0
  let spanHasScheme = false
  let pathStart = 0
  let partStart = 0
  while ((m = MADE_EXT_RE.exec(text)) !== null) {
    const dotIdx = m.index
    const end = dotIdx + m[0].length
    while (cursor < dotIdx) {
      const ch = text.charCodeAt(cursor)
      if (isUrlDelim(ch)) {
        spanHasScheme = false
        pathStart = cursor + 1
        partStart = cursor + 1
      } else if (isPathDelim(ch)) {
        pathStart = cursor + 1
        partStart = cursor + 1
      } else if (isListDelim(ch)) {
        partStart = cursor + 1
      } else if (
        !spanHasScheme &&
        ch === 58 &&
        cursor + 2 < text.length &&
        text.charCodeAt(cursor + 1) === 47 &&
        text.charCodeAt(cursor + 2) === 47
      ) {
        spanHasScheme = true
      }
      cursor++
    }
    if (spanHasScheme || partStart >= dotIdx) continue
    const ext = m[1].toLowerCase()
    let set = into.get(ext)
    if (!set) {
      set = new Set<string>()
      into.set(ext, set)
    }
    set.add(text.slice(Math.max(partStart, end - 256), end))
    if (pathStart < partStart) {
      set.add(text.slice(Math.max(pathStart, end - 256), end))
    }
  }
}

function scanDetailStrings(value: unknown, into: Map<string, Set<string>>, depth = 0): void {
  if (value === null || value === undefined || depth > 16) return
  if (typeof value === 'string') {
    scanMadeTokens(value, into)
    return
  }
  if (typeof value !== 'object') return
  const maybeJson = value as { toJSON?: unknown }
  if (typeof maybeJson.toJSON === 'function') {
    const serialized = (maybeJson.toJSON as () => unknown)()
    if (serialized !== value) {
      scanDetailStrings(serialized, into, depth + 1)
      return
    }
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) scanDetailStrings(value[i], into, depth + 1)
    return
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    scanMadeTokens(k, into)
    scanDetailStrings(obj[k], into, depth + 1)
  }
}

const tokensByTool = new WeakMap<Tool, { summary: string; detail: Tool['detail']; byExt: Map<string, Set<string>> }>()

function toolMadeTokens(item: Tool): Map<string, Set<string>> {
  const cached = tokensByTool.get(item)
  if (cached && cached.summary === item.summary && cached.detail === item.detail) {
    return cached.byExt
  }
  const byExt = new Map<string, Set<string>>()
  scanMadeTokens(item.summary, byExt)
  scanDetailStrings(item.detail, byExt)
  tokensByTool.set(item, { summary: item.summary, detail: item.detail, byExt })
  return byExt
}

interface RevCharTrie {
  children: Map<number, RevCharTrie>
}

function buildRevTrie(bucket: Set<string>): RevCharTrie {
  const root: RevCharTrie = { children: new Map() }
  for (const tok of bucket) {
    let node = root
    for (let i = tok.length - 1; i >= 0; i--) {
      const code = tok.charCodeAt(i)
      let next = node.children.get(code)
      if (!next) {
        next = { children: new Map() }
        node.children.set(code, next)
      }
      node = next
    }
  }
  return root
}

function trimTrailingMadePunct(raw: string): string {
  let end = raw.length
  while (end > 0) {
    const ch = raw.charCodeAt(end - 1)
    if (ch === 46 || ch === 44 || ch === 59 || ch === 58 || ch === 33 || ch === 63) end--
    else break
  }
  return end === raw.length ? raw : raw.slice(0, end)
}

function computeMade(run: Item[], start: number, end: number): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (p: string) => {
    if (!seen.has(p)) {
      seen.add(p)
      out.push(p)
    }
  }
  const byExt = new Map<string, Set<string>>()
  for (let i = start; i < end; i++) {
    const item = run[i]
    if (item.kind !== 'tool') continue
    if (item.status === 'failed' || item.detailType === 'fetch' || item.detailType === 'search') continue
    const toolMap = toolMadeTokens(item)
    for (const [ext, set] of toolMap) {
      let merged = byExt.get(ext)
      if (!merged) {
        merged = new Set<string>()
        byExt.set(ext, merged)
      }
      for (const tok of set) merged.add(tok)
    }
    if (item.detailType === 'write') {
      const path = field(item.detail, 'filePath') ?? item.summary
      if (madeKind(path)) add(path)
    }
  }
  if (byExt.size === 0) return out
  let reply: string | undefined
  for (let i = end - 1; i >= start; i--) {
    const it = run[i]
    if (it.kind === 'assistant') {
      reply = it.text
      break
    }
  }
  if (reply === undefined) return out
  let trieByExt: Map<string, RevCharTrie> | null = null
  for (const raw of reply.split(/[\s`()[\]<>"'*|，。；：！？、《》「」『』（）]+/)) {
    const word = trimTrailingMadePunct(raw)
    if (!madeKind(word) || word.includes('://') || word.startsWith('www.')) continue
    const ext = word.slice(word.lastIndexOf('.') + 1).toLowerCase()
    const bucket = byExt.get(ext)
    if (!bucket) continue
    const lastSlash = word.lastIndexOf('/')
    const base = lastSlash >= 0 ? word.slice(lastSlash + 1) : word
    const dotInBase = base.lastIndexOf('.')
    if (dotInBase <= 0) continue
    if (bucket.has(base)) {
      add(word)
      continue
    }
    if (!trieByExt) trieByExt = new Map()
    let trie = trieByExt.get(ext)
    if (!trie) {
      trie = buildRevTrie(bucket)
      trieByExt.set(ext, trie)
    }
    let node: RevCharTrie | undefined = trie
    let bestStart = -1
    for (let idx = base.length - 1; idx >= 0; idx--) {
      const code = base.charCodeAt(idx)
      node = node.children.get(code)
      if (!node) break
      if (idx < dotInBase) {
        const isLowSurrogate =
          idx > 0 &&
          code >= 0xdc00 &&
          code <= 0xdfff &&
          base.charCodeAt(idx - 1) >= 0xd800 &&
          base.charCodeAt(idx - 1) <= 0xdbff
        if (!isLowSurrogate) bestStart = idx
      }
    }
    if (bestStart === 0) {
      add(word)
    } else if (bestStart > 0) {
      add(base.slice(bestStart))
    }
  }
  return out
}

export function made(run: Item[]): string[] {
  if (run.length === 0) return []
  const cached = turnCards.get(run[0])
  if (cached && sameTurnItems(cached.run, run, 0, run.length)) return cached.madeFiles.slice()
  return computeMade(run, 0, run.length)
}

export interface ArtifactItem {
  path: string
  summary: string
  requestFeedback: boolean
}

function computeArtifacts(run: Item[], start: number, end: number): ArtifactItem[] {
  const byPath = new Map<string, ArtifactItem>()
  for (let i = start; i < end; i++) {
    const item = run[i]
    if (item.kind !== 'tool' || item.status === 'failed' || item.status === 'canceled') continue
    if (item.detailType !== 'write' && item.detailType !== 'edit') continue
    const meta = item.detail.artifact as Record<string, unknown> | undefined
    if (!meta || typeof meta !== 'object' || meta.userFacing !== true) continue
    const path = (field(item.detail, 'filePath') ?? item.summary).trim()
    if (!path) continue
    const summary = typeof meta.summary === 'string' ? meta.summary.trim() : ''
    const requestFeedback = meta.requestFeedback === true
    const prev = byPath.get(path)
    byPath.set(path, {
      path,
      summary: summary || prev?.summary || '',
      requestFeedback: requestFeedback || prev?.requestFeedback === true,
    })
  }
  return [...byPath.values()]
}

export function artifacts(run: Item[]): ArtifactItem[] {
  if (run.length === 0) return []
  const cached = turnCards.get(run[0])
  if (cached && sameTurnItems(cached.run, run, 0, run.length)) return cached.artifacts.slice()
  return computeArtifacts(run, 0, run.length)
}

export function turnArtifacts(items: Item[], start: number, end: number, cwd: string): ArtifactItem[] {
  if (start >= end) return []
  const base = cwd.replace(/\/+$/, '')
  const cached = turnCards.get(items[start])
  const raw =
    cached && sameTurnItems(cached.run, items, start, end) ? cached.artifacts : computeArtifacts(items, start, end)
  return raw.map((a) => ({
    ...a,
    path:
      a.path.startsWith('/') || a.path.startsWith('~/') || !base ? a.path : `${base}/${a.path.replace(/^\.\//, '')}`,
  }))
}

export interface Summary {
  commands: number
  edited: number
  read: number
  searches: number
  fetches: number
  agents: number
  workflows: number
  plans: number
  other: number
  running: number
  failed: number
}

export function summarize(run: Item[], excludeDockedSubagents = false): Summary {
  const s: Summary = {
    commands: 0,
    edited: 0,
    read: 0,
    searches: 0,
    fetches: 0,
    agents: 0,
    workflows: 0,
    plans: 0,
    other: 0,
    running: 0,
    failed: 0,
  }
  const edited = new Set<string>()
  const read = new Set<string>()
  run.forEach((item, n) => {
    if (item.kind !== 'tool') return
    if (excludeDockedSubagents && isDockedSubagentTool(item)) return
    const file = item.summary || `#${n}`
    switch (item.detailType) {
      case 'shell':
        s.commands++
        break
      case 'edit':
      case 'write':
        edited.add(file)
        break
      case 'read':
        read.add(file)
        break
      case 'search':
        s.searches++
        break
      case 'fetch':
        s.fetches++
        break
      case 'sub_agent':
        s.agents++
        break
      case 'workflow':
        s.workflows++
        break
      case 'plan':
        s.plans++
        break
      default:
        if (item.name.toLowerCase().includes('todo')) s.plans++
        else s.other++
    }
    if (item.status === 'running') s.running++
    else if (item.status === 'failed') s.failed++
    else if (item.status !== 'canceled' && item.error !== undefined) s.failed++
  })
  s.edited = edited.size
  s.read = read.size
  return s
}

const PHRASES: [keyof Summary, string, string][] = [
  ['commands', 'ran 1 command', 'ran {} commands'],
  ['edited', 'edited 1 file', 'edited {} files'],
  ['read', 'read 1 file', 'read {} files'],
  ['searches', 'ran 1 search', 'ran {} searches'],
  ['fetches', 'fetched 1 page', 'fetched {} pages'],
  ['agents', 'ran 1 agent', 'ran {} agents'],
  ['workflows', 'ran 1 workflow', 'ran {} workflows'],
  ['plans', 'updated the plan', 'updated the plan {} times'],
  ['other', '1 other action', '{} other actions'],
]

export function describe(s: Summary): string {
  const text = PHRASES.filter(([k]) => s[k] > 0)
    .map(([k, one, many]) => (s[k] === 1 ? t(one) : tf(many, s[k])))
    .join(t(', '))
  return text.charAt(0).toUpperCase() + text.slice(1)
}

const TIME_CACHE_MAX = 2048
const msCache = new Map<string, number | undefined>()
const dayKeyCache = new Map<number, number>()

function msOf(iso: string | undefined): number | undefined {
  if (!iso) return undefined
  const hit = msCache.get(iso)
  if (hit !== undefined || msCache.has(iso)) return hit
  const parsed = Date.parse(iso)
  const val = Number.isFinite(parsed) ? parsed : undefined
  if (msCache.size >= TIME_CACHE_MAX) msCache.clear()
  msCache.set(iso, val)
  return val
}

function dayKeyOf(ms: number): number {
  const hit = dayKeyCache.get(ms)
  if (hit !== undefined) return hit
  const d = new Date(ms)
  const key = d.getFullYear() * 10000 + d.getMonth() * 100 + d.getDate()
  if (dayKeyCache.size >= TIME_CACHE_MAX) dayKeyCache.clear()
  dayKeyCache.set(ms, key)
  return key
}

const sameDay = (a: number, b: number): boolean => dayKeyOf(a) === dayKeyOf(b)

const atOf = (item: Item | undefined): string | undefined =>
  item && (item.kind === 'user' || item.kind === 'assistant' || item.kind === 'tool' || item.kind === 'handoff')
    ? item.at
    : undefined

export function turnDuration(items: Item[], start: number, end: number): number | undefined {
  if (items[start]?.kind !== 'user') return undefined
  const from = msOf(items[start].at)
  if (from === undefined) return undefined
  let to: number | undefined
  for (let i = start + 1; i < end; i++) {
    const ms = msOf(atOf(items[i]))
    if (ms !== undefined && (to === undefined || ms > to)) to = ms
  }
  return to !== undefined && to >= from ? Math.floor((to - from) / 1000) : undefined
}

export function workTally(items: Item[], start: number, end: number): [Tally, number | undefined] {
  const tl = tally(items.slice(start, end))
  const from = start > 0 ? msOf(atOf(items[start - 1])) : undefined
  let to: number | undefined
  for (let i = start; i <= end && i < items.length; i++) {
    const ms = msOf(atOf(items[i]))
    if (ms !== undefined && (to === undefined || ms > to)) to = ms
  }
  return [tl, from !== undefined && to !== undefined && to >= from ? Math.floor((to - from) / 1000) : undefined]
}

export function workSummary(
  items: Item[],
  start: number,
  end: number,
  excludeDockedSubagents = false,
): [Summary, number, number] {
  const run = items.slice(start, end)
  const [a, r] = changes(run).reduce(([a, r], c) => [a + c.added, r + c.removed], [0, 0])
  return [summarize(run, excludeDockedSubagents), a, r]
}

export function turnStart(items: Item[], index: number): number {
  for (let i = index - 1; i >= 0; i--) if (isHumanTurnStart(items[i])) return i + 1
  return 0
}

export function formatTurnMeta(meta: Pick<TurnMeta, 'took' | 'steps'>, zh: boolean, includeDuration = true): string {
  const parts: string[] = []
  if (includeDuration && meta.took !== undefined) parts.push(tookLabel(meta.took, zh))
  if (meta.steps > 0) parts.push(zh ? `${meta.steps} 步` : meta.steps === 1 ? '1 step' : `${meta.steps} steps`)
  return parts.join(' · ')
}

export function turnMade(items: Item[], start: number, end: number, cwd: string): string[] {
  if (start >= end) return []
  const cached = turnCards.get(items[start])
  const raw = cached && sameTurnItems(cached.run, items, start, end) ? cached.madeFiles : computeMade(items, start, end)
  const base = cwd.replace(/\/+$/, '')
  const paths = raw.map((p) =>
    p.startsWith('/') || p.startsWith('~/') || !cwd ? p : `${base}/${p.replace(/^\.\//, '')}`,
  )
  return [...new Set(paths)]
}

export function turns(
  items: Item[],
  firstLine: (text: string) => string,
): { index: number; message: string; reply: string }[] {
  const out: { index: number; message: string; reply: string }[] = []
  items.forEach((item, n) => {
    if (isHumanTurnStart(item)) out.push({ index: n, message: firstLine(item.text), reply: '' })
    else if (item.kind === 'assistant') {
      const last = out[out.length - 1]
      if (last) {
        let head = item.text.length > 800 ? item.text.slice(0, 800) : item.text
        if (head.length === 800) {
          const code = head.charCodeAt(799)
          if (code >= 0xd800 && code <= 0xdbff) head = head.slice(0, 799)
        }
        const plain = Array.from(head.replace(/[#*`>]/g, ''))
          .slice(0, 220)
          .join('')
        const cleaned = plain.split(/\s+/).filter(Boolean).join(' ')
        if (cleaned) last.reply = cleaned
      }
    }
  })
  return out
}

export function tokensIn(text: string): number {
  let narrow = 0
  let wide = 0
  for (const c of text) {
    if (c.charCodeAt(0) < 128) narrow++
    else wide++
  }
  return Math.floor(narrow / 4) + wide
}

export function shortCount(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}
