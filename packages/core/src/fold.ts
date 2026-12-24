// Runs of tool calls folded into one summary row, as the conversation shows
// them: "Ran 3 commands, edited 2 files". Pure: items in, display rows out.

import { editCountsOf } from './diff'
import { t, tf } from './i18n'
import { tookLabel } from './text'
import { type Item, type OrchestrationDeliveryWorker, parseOrchestrationDelivery, visibleInlineTodos } from './timeline'

type Tool = Extract<Item, { kind: 'tool' }>

/** Minimum gap between turns (ms) before showing another centered timestamp divider on the same day. */
export const TIME_GAP_MS = 5 * 60 * 1000

/** Where turn timing & trace metadata appear: four corners or hidden. */
export type TurnDurationPlacement = 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right' | 'off'

export const TURN_DURATION_PLACEMENTS = ['bottom-left', 'bottom-right', 'top-left', 'top-right', 'off'] as const

/** Pure-text turns with no process work and shorter than this rest silent until hovered (bottom placements). */
export const TRIVIAL_TURN_SECS = 5

export const isTopTurnDuration = (p: TurnDurationPlacement): boolean => p === 'top-left' || p === 'top-right'
export const isBottomTurnDuration = (p: TurnDurationPlacement): boolean => p === 'bottom-left' || p === 'bottom-right'

/** Orthogonal turn-level timing and step summary, decoupled from process disclosure rows. */
export interface TurnMeta {
  /** Stable per-turn key (`tm:<messageId>` or fallback). */
  id: string
  /** Index of the opening human user message (or first item) of this turn. */
  start: number
  /** First item index after the human user message (`start + 1` when opened by a user message). */
  body: number
  /** Exclusive end index of this turn in `items`. */
  end: number
  /** Index of the final assistant reply item, when this turn has one. */
  reply?: number
  /** True while this turn is still actively running. */
  live: boolean
  /** Settled total elapsed seconds once done; undefined while live or untimed. */
  took?: number
  /** Tool call count executed in this turn. */
  steps: number
  /** True when the turn performed process work (tools, thinking, or orchestration). */
  hasWork: boolean
}

/** Whether a settled turn is a brief plain-text exchange that should rest quiet until hovered. */
export function isTrivialTurn(meta: TurnMeta): boolean {
  return !meta.live && !meta.hasWork && (meta.took === undefined || meta.took < TRIVIAL_TURN_SECS)
}

/** A run of tool calls, or a turn's work: items `start..end`. Pure process disclosure — never carries turn duration. */
export interface Group {
  start: number
  end: number
  /** The first call's id: the same as the run grows and older pages load. */
  id: string
  /** The agent is still at work in it. */
  live: boolean
  /** Its steps show under it. */
  open: boolean
}

export type Row =
  /** Centered timestamp divider above a turn when separated from the previous turn by enough time (or a new day). */
  | { kind: 'time'; at: string; id: string }
  /** `grouped`: under an open group's line, indented. `orchNested`: inside an expanded orchestration run trace. `turnEnd`: nothing of the agent's follows it in the turn. */
  | { kind: 'item'; index: number; grouped: boolean; orchNested?: boolean; turnEnd: boolean; turnMeta?: TurnMeta }
  /**
   * Pure thinking disclosure in quiet mode (when there are no tool groups):
   * "Thinking…" while live, "Thought >" once done. Never carries a clock (Single Clock Owner).
   */
  | {
      kind: 'thought'
      start: number
      end: number
      id: string
      open: boolean
      live?: boolean
    }
  /**
   * Standalone turn timing & trace row: rendered at top of turn (`top-left`/`top-right`, owning the live clock),
   * or at bottom of turn when a settled turn has no final assistant reply to host TurnFooter.
   */
  | { kind: 'turn-meta'; meta: TurnMeta; position: 'top' | 'bottom' }
  | { kind: 'group'; group: Group; orchNested?: boolean }
  | { kind: 'work'; group: Group }
  /**
   * Multi-agent orchestration run within a single human turn: aggregates worker
   * dispatches, callbacks, and interim status narrations into one collapsible block.
   */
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
  | { kind: 'changes'; start: number; end: number; id: string }
  | { kind: 'made'; start: number; end: number; id: string }
  | { kind: 'artifacts'; start: number; end: number; id: string }
  /** While the agent works, the line at the conversation's end. */
  | { kind: 'live' }

export function rowKey(row: Row): string {
  switch (row.kind) {
    case 'time':
      return `t:${row.id}`
    case 'item':
      return String(row.index)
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

/**
 * How the conversation shows the agent's work (the `toolCalls` setting):
 * `quiet` (the default) reads as Claude's apps do: what the agent says in
 * full, each run of steps between its words one line ("Ran 6 commands ›"),
 * its thinking in that line; `stream` shows each step as it happens, the
 * turn one line once done.
 */
export type ToolDisplay = 'quiet' | 'stream'

export interface FoldOptions {
  /**
   * True when the host view pins the active (incomplete) task list in a dock
   * above the composer. Incomplete `todo` items are omitted from the timeline
   * stream while completed checklists remain as settled milestone cards.
   */
  dockedTodos?: boolean
  /** Where turn timing & trace metadata render. Defaults to `'bottom-left'`. */
  turnDuration?: TurnDurationPlacement
  /**
   * True briefly after a turn ends while the host lets the eye watch stream-mode
   * steps fold and summary cards appear. Affects process-row folding & cards only,
   * never reverting `TurnMeta` back to live.
   */
  settling?: boolean
}

/** How many calls in a row make one line of them. */
const GROUP_MIN = 3

const isTool = (i: Item | undefined): i is Tool => i?.kind === 'tool'
const statusOf = (i: Item): string => (i.kind === 'tool' ? i.status : '')

const isHumanTurnStart = (i: Item | undefined): i is Extract<Item, { kind: 'user' }> =>
  i?.kind === 'user' && i.source !== 'orchestration'
const isOrchDelivery = (i: Item | undefined): i is Extract<Item, { kind: 'user' }> =>
  i?.kind === 'user' && i.source === 'orchestration'

export interface OrchRunSummary {
  workers: OrchestrationDeliveryWorker[]
  phases: { id: string; label: string; workers: OrchestrationDeliveryWorker[] }[]
  completedCount: number
  problemCount: number
  interruptedCount: number
  /** Interrupted workers later superseded by a completed worker in the same phase or role. */
  recoveredInterruptedCount: number
  /** Interrupted workers with no subsequent completed replacement in the same phase or role. */
  unrecoveredInterruptedCount: number
  failedCount: number
}

/** Aggregates all orchestration delivery items inside `items[start..end)` into phased worker rows. */
export function summarizeOrchRun(items: Item[], start: number, end: number): OrchRunSummary {
  const workers: OrchestrationDeliveryWorker[] = []
  const seenKey = new Map<string, number>()
  for (let i = start; i < end; i++) {
    const it = items[i]
    if (!isOrchDelivery(it)) continue
    for (const w of parseOrchestrationDelivery(it)) {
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
  const baseTaskLabel = (label: string): string =>
    label
      .replace(/\s*\([^)]*\)\s*$/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
  let completedCount = 0
  let interruptedCount = 0
  let recoveredInterruptedCount = 0
  let failedCount = 0
  for (let i = 0; i < workers.length; i++) {
    const w = workers[i]
    if (w.status === 'interrupted') {
      interruptedCount++
      const wBase = baseTaskLabel(w.label)
      const recovered = workers.slice(i + 1).some((later) => {
        if (later.status !== 'completed') return false
        // Case 1: The exact same worker was resumed/retried and finished.
        if (w.workerId && later.workerId && later.workerId === w.workerId) return true
        // Case 2: A successor in a compatible wave & role completed the same task label.
        if (w.role && later.role && later.role !== w.role) return false
        if (w.group && later.group && later.group !== w.group) return false
        const laterBase = baseTaskLabel(later.label)
        return (
          wBase.length > 0 &&
          (laterBase === wBase || laterBase.startsWith(`${wBase} `) || wBase.startsWith(`${laterBase} `))
        )
      })
      if (recovered) recoveredInterruptedCount++
    } else if (w.status === 'failed') {
      failedCount++
    } else if (w.status === 'completed') {
      completedCount++
    }
  }
  const unrecoveredInterruptedCount = interruptedCount - recoveredInterruptedCount
  return {
    workers,
    phases,
    completedCount,
    problemCount: unrecoveredInterruptedCount + failedCount,
    interruptedCount,
    recoveredInterruptedCount,
    unrecoveredInterruptedCount,
    failedCount,
  }
}

/** The display rows for `items`. `running`: the agent's turn goes on. `choice`: what the user opened or closed, by id. */
export function foldAs(
  items: Item[],
  running: boolean,
  choice: Record<string, boolean>,
  display: ToolDisplay,
  options?: FoldOptions,
): Row[] {
  const rows: Row[] = []
  const inlineTodos = visibleInlineTodos(items, options?.dockedTodos === true)
  const hiddenTodo = (idx: number): boolean => items[idx]?.kind === 'todo' && !inlineTodos.has(idx)
  const placement: TurnDurationPlacement = options?.turnDuration ?? 'bottom-left'
  const settling = options?.settling === true
  let start = 0
  let prevActivityMs: number | undefined
  while (start < items.length) {
    let end = start + 1
    while (end < items.length && !isHumanTurnStart(items[end])) end++
    let leadAt: string | undefined
    let leadMs: number | undefined
    for (let i = start; i < end; i++) {
      const at = atOf(items[i])
      const ms = msOf(at)
      if (at && ms !== undefined) {
        leadAt = at
        leadMs = ms
        break
      }
    }
    if (leadAt && leadMs !== undefined) {
      const show =
        prevActivityMs === undefined || !sameDay(prevActivityMs, leadMs) || leadMs - prevActivityMs >= TIME_GAP_MS
      if (show) {
        const lead = items[start]
        const id = lead?.kind === 'user' && lead.messageId ? lead.messageId : `${start}:${leadAt}`
        rows.push({ kind: 'time', at: leadAt, id })
      }
    }
    turn(items, start, end, running, settling, choice, display, hiddenTodo, placement, rows)
    for (let i = start; i < end; i++) {
      const ms = msOf(atOf(items[i]))
      if (ms !== undefined && (prevActivityMs === undefined || ms > prevActivityMs)) prevActivityMs = ms
    }
    start = end
  }
  return rows
}

function stableTurnKey(prefix: string, items: Item[], start: number): string {
  const lead = items[start]
  if (lead?.kind === 'user' && lead.messageId) return `${prefix}:${lead.messageId}`
  if (lead?.kind === 'user' && lead.at) return `${prefix}:${lead.at}:${start}`
  return `${prefix}:#${start}`
}

/** Index of the opening human prompt of the latest turn in `items`, or `0` if the page starts mid-turn. */
export function lastTurnStart(items: Item[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (isHumanTurnStart(items[i])) return i
  }
  return 0
}

/**
 * Stable turn key for a live clock, shared between top (`TurnMeta`) and bottom (`LiveRow`) owners.
 * - When the opening human prompt is on the page, uses its stable turn key.
 * - When the opening prompt fell outside the loaded window (e.g. a 200/300-item tail poll), uses the
 *   window-invariant mid-turn key `'tm:mid'` so sliding-window updates never reset the clock.
 */
export function liveTurnKey(items: Item[], start: number): string {
  return isHumanTurnStart(items[start]) ? stableTurnKey('tm', items, start) : 'tm:mid'
}

/** Immutable opening human prompt timestamp (ms) at `items[start]`, or `undefined` if untimed or off-page. */
export function turnHumanStartedAt(items: Item[], start: number): number | undefined {
  const lead = items[start]
  return isHumanTurnStart(lead) ? msOf(lead.at) : undefined
}

/** Earliest recorded timestamp (ms) for a turn slice `items[start..end]`, preferring the opening human message. */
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

/** Clears any cached live-clock start for `scope` (called when a run finishes). */
export function clearLiveTurnStart(scope: string): void {
  liveStartByScope.delete(scope)
}

/**
 * Resolves a stable, monotonic start timestamp (ms) for an active live turn:
 * - Always prefers the immutable opening human prompt timestamp (`humanAtMs`) when present AND retains it
 *   for the active run so if a later tail poll pushes the opening prompt off the page (`'tm:mid'`), the
 *   clock continues smoothly without jumping backward.
 * - Otherwise preserves the earliest observed fallback timestamp (or first-seen wall time) across streaming
 *   deltas, sliding-window polls, and placement switches (`LiveRow` <-> `TurnMetaRow`), while isolating
 *   consecutive runs via `clearLiveTurnStart(scope)` and `runHint` (`agent.lastUserMessageAt`).
 */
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
  // The opening message is before the rows loaded: when it was sent is known all the same.
  const sent = turnKey === 'tm:mid' && runHint ? Date.parse(runHint) : NaN
  const candidate = sent <= seen ? sent : seen
  const sameRun =
    !!prev && prev.runHint === runHint && (prev.key === turnKey || turnKey === 'tm:mid' || prev.key === 'tm:mid')
  const startedAt = sameRun ? Math.min(prev.startedAt, candidate) : candidate
  if (!prev || prev.key !== turnKey || prev.runHint !== runHint || prev.startedAt !== startedAt) {
    setLiveStart(scope, { key: turnKey, runHint, startedAt })
  }
  return startedAt
}

function turn(
  items: Item[],
  start: number,
  end: number,
  running: boolean,
  settling: boolean,
  choice: Record<string, boolean>,
  display: ToolDisplay,
  hiddenTodo: (idx: number) => boolean,
  placement: TurnDurationPlacement,
  rows: Row[],
): void {
  let body = start
  const hasHumanLead = isHumanTurnStart(items[start])
  if (hasHumanLead) {
    rows.push({ kind: 'item', index: start, grouped: false, turnEnd: false })
    body++
  }
  const live = running && end === items.length
  const settlingTurn = !live && settling && end === items.length
  const took = live ? undefined : turnDuration(items, start, end)

  // Inspect turn structure once: orchestration deliveries, thoughts, tool count, and final reply.
  const deliveries: number[] = []
  const thoughts: number[] = []
  let steps = 0
  let broke = false
  for (let i = body; i < end; i++) {
    const it = items[i]
    if (isOrchDelivery(it)) deliveries.push(i)
    else if (it.kind === 'reasoning' && it.text.trim()) thoughts.push(i)
    else if (it.kind === 'tool') {
      steps++
      if (!live && it.status === 'canceled') broke = true
    } else if (!live && it.kind === 'error') {
      broke = true
    }
  }
  const replyFloor = deliveries.length > 0 ? deliveries[deliveries.length - 1] + 1 : body
  let finalReply: number | undefined
  for (let i = end - 1; i >= replyFloor; i--) {
    if (items[i].kind === 'assistant') {
      if (!items.slice(i + 1, end).some(work)) finalReply = i
      break
    }
  }
  const hasWork = steps > 0 || thoughts.length > 0 || deliveries.length > 0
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
  // Emit a top TurnMeta row for human-opened turns and for mid-turn paginated slices while live
  // (or with tool steps), so top placements never drop the live clock when history starts mid-turn.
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

  // Multi-agent orchestration run inside this human turn: aggregate all worker callbacks,
  // dispatches, and interim status narrations under one collapsible run header so the
  // human conversation stays clean at O(1) reading cost regardless of worker count.
  if (deliveries.length > 0) {
    const orchEnd = !live && finalReply !== undefined ? finalReply : end
    const summary = summarizeOrchRun(items, body, orchEnd)
    const lead = items[start]
    const firstDel = items[deliveries[0]]
    const id =
      lead?.kind === 'user' && lead.messageId
        ? `orch:${lead.messageId}`
        : firstDel?.kind === 'user' && firstDel.messageId
          ? `orch:${firstDel.messageId}`
          : `orch:#${body}`
    // Expanded by default while live (or awaiting final reply); auto-collapses once settled.
    const defaultOpen = live || finalReply === undefined
    const open = choice[id] ?? defaultOpen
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
        quietRange(items, body, orchEnd, running, choice, hiddenTodo, rows)
      } else {
        foldRange(items, body, orchEnd, running, choice, hiddenTodo, rows)
      }
      for (let i = before; i < rows.length; i++) {
        const r = rows[i]
        if (r.kind === 'item') {
          r.orchNested = true
          // Interim assistant narrations inside an orchestration run are trace notes, not the turn's final reply:
          // clearing `turnEnd` suppresses empty ReplyActions/TurnFooter spacers inside the vertical trace rail.
          r.turnEnd = false
        } else if (r.kind === 'group') {
          r.orchNested = true
        }
      }
    } else {
      for (let i = body; i < orchEnd; i++) {
        const k = items[i].kind
        if (k === 'error' || k === 'compaction' || k === 'handoff' || (k === 'todo' && !hiddenTodo(i))) {
          rows.push({ kind: 'item', index: i, grouped: false, turnEnd: false })
        }
      }
    }
    if (!live && finalReply !== undefined) {
      rows.push({
        kind: 'item',
        index: finalReply,
        grouped: false,
        turnEnd: true,
      })
      if (display === 'quiet') {
        quietRange(items, finalReply + 1, end, running, choice, hiddenTodo, rows)
      } else {
        foldRange(items, finalReply + 1, end, running, choice, hiddenTodo, rows)
      }
    }
    attachBottomMeta()
    if (!live && !settlingTurn) cards(items, body, end, rows)
    return
  }

  if (display === 'quiet') {
    const before = rows.length
    quietRange(items, body, end, running, choice, hiddenTodo, rows)
    const added = rows.slice(before)
    const hasDisclosure = added.some((r) => r.kind === 'group' || r.kind === 'thought')
    if (!hasDisclosure && thoughts.length > 0) {
      // Thinking alone in quiet mode: pure process disclosure row ("Thinking…" -> "Thought >"), never carrying a clock.
      const id = stableTurnKey('th', items, start)
      const open = choice[id] ?? false
      const extra: Row[] = [{ kind: 'thought', start: body, end, id, open, ...(live ? { live } : {}) }]
      if (open) for (const index of thoughts) extra.push({ kind: 'item', index, grouped: true, turnEnd: false })
      let at = rows.findIndex((r, k) => k >= before && r.kind === 'item' && r.index > thoughts[0])
      if (at < 0) at = rows.length
      rows.splice(at, 0, ...extra)
    }
    attachBottomMeta()
    if (!live && !settlingTurn) cards(items, body, end, rows)
    return
  }

  // Stream mode: each step as it happens, folded into one WorkLine once done.
  const workEnd = finalReply ?? end
  let first = -1
  for (let i = body; i < workEnd; i++) {
    if (work(items[i])) {
      first = i
      break
    }
  }
  if (first < 0) {
    foldRange(items, body, end, running, choice, hiddenTodo, rows)
    attachBottomMeta()
    return
  }
  const firstItem = items[first]
  const id = firstItem.kind === 'tool' && firstItem.callId ? `w:${firstItem.callId}` : `w:#${first}`
  // Stopped or failed: as it ran, to show where it ended.
  if (live || settlingTurn || broke) {
    foldRange(items, body, end, running, choice, hiddenTodo, rows)
  } else {
    const open = choice[id] ?? false
    rows.push({ kind: 'work', group: { start: body, end: workEnd, id, live, open } })
    if (open) {
      for (let index = body; index < workEnd; index++) {
        if (!hiddenTodo(index)) rows.push({ kind: 'item', index, grouped: true, turnEnd: false })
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
          (k === 'todo' && !hiddenTodo(i))
        )
          rows.push({ kind: 'item', index: i, grouped: false, turnEnd: false })
      }
    }
    if (finalReply !== undefined) {
      rows.push({ kind: 'item', index: finalReply, grouped: false, turnEnd: turnEnd(items, finalReply, hiddenTodo) })
      foldRange(items, finalReply + 1, end, running, choice, hiddenTodo, rows)
    }
  }
  attachBottomMeta()
  if (!live && !settlingTurn) cards(items, body, end, rows)
}

const work = (i: Item | undefined) => i?.kind === 'tool' || i?.kind === 'reasoning'
const isSubAgentTool = (i: Item | undefined) =>
  i?.kind === 'tool' && (i.detailType === 'sub_agent' || i.detailType === 'workflow')

type CardKind = 'changes' | 'made' | 'artifacts'
const turnCards = new WeakMap<Item, { run: Item[]; callId?: string; kinds: CardKind[] }>()

/** Cache only card decisions. Indices, fallback ids and mutable rows belong to the current fold. */
function cards(items: Item[], start: number, end: number, rows: Row[]): void {
  if (start === end) return
  const key = items[start]
  let cached = turnCards.get(key)
  if (!cached || cached.run.length !== end - start || !cached.run.every((item, i) => item === items[start + i])) {
    const run = items.slice(start, end)
    const first = run.find((x): x is Tool => isTool(x) && !!x.callId)
    const files = made(run)
    const kinds: CardKind[] = []
    if (changesExceptMade(run, files).length) kinds.push('changes')
    if (files.length) kinds.push('made')
    if (artifacts(run).length) kinds.push('artifacts')
    cached = { run, callId: first?.callId, kinds }
    turnCards.set(key, cached)
  }
  const id = cached.callId ? `w:${cached.callId}` : `w:#${start}`
  for (const kind of cached.kinds) rows.push({ kind, start, end, id })
}

/**
 * Items `from..to` quietly: each run of steps one line (its thinking in it;
 * thinking alone, between words, shows only in full mode), the rest as it is.
 */
function quietRange(
  items: Item[],
  from: number,
  to: number,
  running: boolean,
  choice: Record<string, boolean>,
  hiddenTodo: (idx: number) => boolean,
  rows: Row[],
): void {
  let i = from
  const quietRun = (idx: number) => (work(items[idx]) && !isSubAgentTool(items[idx])) || hiddenTodo(idx)
  while (i < to) {
    if (!quietRun(i)) {
      rows.push({ kind: 'item', index: i, grouped: false, turnEnd: turnEnd(items, i, hiddenTodo) })
      i++
      continue
    }
    let end = i
    while (end < to && quietRun(end)) end++
    const run = items.slice(i, end)
    if (run.some(isTool)) {
      const firstCall = run.find((x): x is Tool => isTool(x) && !!x.callId)
      const id = firstCall?.callId ?? `#${i}`
      const live = running && (end === items.length || run.some((x) => statusOf(x) === 'running'))
      const open = choice[id] ?? false
      rows.push({ kind: 'group', group: { start: i, end, id, live, open } })
      if (open)
        for (let index = i; index < end; index++) {
          if (!hiddenTodo(index)) rows.push({ kind: 'item', index, grouped: true, turnEnd: false })
        }
    } else if (run.some((x) => x.kind === 'reasoning') && end < to && isSubAgentTool(items[end])) {
      // Standalone reasoning immediately preceding a surfaced sub-agent / workflow row stays discoverable.
      const id = `th:#${i}`
      const open = choice[id] ?? false
      const live = running && end === items.length
      rows.push({ kind: 'thought', start: i, end, id, open, ...(live ? { live } : {}) })
      if (open)
        for (let index = i; index < end; index++) {
          if (items[index].kind === 'reasoning') rows.push({ kind: 'item', index, grouped: true, turnEnd: false })
        }
    }
    i = end
  }
}

/** Items `from..to` as they happened: three calls in a row or more one line. */
function foldRange(
  items: Item[],
  from: number,
  to: number,
  running: boolean,
  choice: Record<string, boolean>,
  hiddenTodo: (idx: number) => boolean,
  rows: Row[],
): void {
  let i = from
  while (i < to) {
    if (hiddenTodo(i)) {
      i++
      continue
    }
    let end = i
    let tools = 0
    while (end < to && (isTool(items[end]) || hiddenTodo(end))) {
      if (isTool(items[end])) tools++
      end++
    }
    while (end > i && hiddenTodo(end - 1)) end--
    if (tools < GROUP_MIN) {
      rows.push({ kind: 'item', index: i, grouped: false, turnEnd: turnEnd(items, i, hiddenTodo) })
      i++
      continue
    }
    const run = items.slice(i, end)
    const firstCall = run.find((x): x is Tool => isTool(x) && !!x.callId)
    const id = firstCall?.callId ?? `#${i}`
    const live = running && (end === items.length || run.some((x) => statusOf(x) === 'running'))
    const open = choice[id] ?? false
    rows.push({ kind: 'group', group: { start: i, end, id, live, open } })
    if (open) {
      for (let index = i; index < end; index++) {
        if (!hiddenTodo(index)) rows.push({ kind: 'item', index, grouped: true, turnEnd: false })
      }
    } else if (live) {
      for (let index = i; index < end; index++)
        if (statusOf(items[index]) === 'running') rows.push({ kind: 'item', index, grouped: true, turnEnd: false })
    }
    i = end
  }
}

/** Whether item `i` ends what the agent did in its turn. */
function turnEnd(items: Item[], i: number, hiddenTodo: (idx: number) => boolean): boolean {
  let nextIdx = i + 1
  while (nextIdx < items.length && hiddenTodo(nextIdx)) nextIdx++
  const next = items[nextIdx]
  return !(next && (next.kind === 'tool' || next.kind === 'reasoning' || next.kind === 'assistant'))
}

/** The row that shows item `index`: its own, or its folded group's. */
export function rowOf(rows: Row[], index: number): number {
  const own = rows.findIndex((r) => r.kind === 'item' && r.index === index)
  if (own >= 0) return own
  return rows.findIndex(
    (r) =>
      ((r.kind === 'group' || r.kind === 'work') && !r.group.open && index >= r.group.start && index < r.group.end) ||
      ((r.kind === 'thought' || r.kind === 'orch') && !r.open && index >= r.start && index < r.end),
  )
}

/** A path as a line has room for: its folder and name. */
export function shortPath(words: string): string {
  if (!(words.startsWith('/') || words.startsWith('~/')) || words.includes(' ')) return words
  return words.replace(/\/+$/, '').split('/').slice(-2).join('/')
}

/** A command as the line has room for: its first line, without the `cd <folder> &&` before it. */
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

/** What a call is about, short. */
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

/** The lines a call of an edit or a write added and took out. */
export function linesOf(tool: Tool): [number, number] {
  return editCountsOf(tool.detail, tool.detailType)
}

/** The files `run`'s calls edited or wrote, each once, in the order first changed. */
export function changes(run: Item[]): FileChange[] {
  const out: FileChange[] = []
  for (const item of run) {
    if (
      item.kind !== 'tool' ||
      !(item.detailType === 'edit' || item.detailType === 'write') ||
      item.status === 'failed' ||
      item.status === 'canceled'
    )
      continue
    const path = (field(item.detail, 'filePath') ?? item.summary).trim()
      ? (field(item.detail, 'filePath') ?? item.summary)
      : ''
    if (!path) continue
    const [added, removed] = linesOf(item)
    const had = out.find((c) => c.path === path)
    if (had) {
      had.added += added
      had.removed += removed
    } else out.push({ path, added, removed })
  }
  return out
}

/** The changes card's files: what `run` changed less what it made for the user. */
export function workChanges(run: Item[]): FileChange[] {
  return changesExceptMade(run, made(run))
}

function changesExceptMade(run: Item[], files: string[]): FileChange[] {
  const same = (a: string, b: string) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)
  return changes(run).filter((c) => !files.some((x) => same(c.path, x)))
}

/** The kinds of file made for the user to open, by extension. */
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
  ch === 44 /* ',' */ ||
  ch === 59 /* ';' */ ||
  ch === 91 /* '[' */ ||
  ch === 93 /* ']' */ ||
  ch === 123 /* '{' */ ||
  ch === 124 /* '|' */ ||
  ch === 125 /* '}' */

/**
 * Single forward O(N) pass extracting extension-indexed candidate filenames:
 * - Never walks backwards across delimiter-free spans (stays O(N) on comma-separated lists).
 * - Preserves filenames containing `,` or `;` (e.g. `sales,final.pdf`) alongside list items.
 */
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
        ch === 58 /* ':' */ &&
        cursor + 2 < text.length &&
        text.charCodeAt(cursor + 1) === 47 /* '/' */ &&
        text.charCodeAt(cursor + 2) === 47 /* '/' */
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
    // Always keep the sub-token for O(1) exact list lookups AND up to 256 chars of the
    // enclosing path-delimited span so exact filenames containing `,`/`;` (e.g. `sales,final.pdf`,
    // `draft.pdf,final.pdf`) match via `endsWith` at any position in a long list while staying O(N).
    set.add(text.slice(Math.max(partStart, end - 256), end))
    if (pathStart < partStart) {
      set.add(text.slice(Math.max(pathStart, end - 256), end))
    }
  }
}

const tokensByTool = new WeakMap<Tool, { summary: string; detail: Tool['detail']; byExt: Map<string, Set<string>> }>()

/**
 * Caches extension-indexed candidate filenames extracted from a tool's summary
 * and detail (excluding URLs), keyed per immutable `Tool` item.
 */
function toolMadeTokens(item: Tool): Map<string, Set<string>> {
  const cached = tokensByTool.get(item)
  if (cached && cached.summary === item.summary && cached.detail === item.detail) {
    return cached.byExt
  }
  const byExt = new Map<string, Set<string>>()
  scanMadeTokens(item.summary, byExt)
  scanMadeTokens(JSON.stringify(item.detail), byExt)
  tokensByTool.set(item, { summary: item.summary, detail: item.detail, byExt })
  return byExt
}

function bucketContainsFile(bucket: Set<string>, file: string): boolean {
  if (bucket.has(file)) return true
  for (const tok of bucket) {
    if (tok.endsWith(file)) return true
  }
  return false
}

/** The files `run` (a turn) made for the user, each once, as written. */
export function made(run: Item[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (p: string) => {
    if (!seen.has(p)) {
      seen.add(p)
      out.push(p)
    }
  }
  const byExt = new Map<string, Set<string>>()
  for (const item of run) {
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
  for (let i = run.length - 1; i >= 0; i--) {
    const it = run[i]
    if (it.kind === 'assistant') {
      reply = it.text
      break
    }
  }
  if (reply === undefined) return out
  for (const raw of reply.split(/[\s`()[\]<>"'*|，。；：！？、《》「」『』（）]+/)) {
    const word = raw.replace(/[.,;:!?]+$/, '')
    if (!madeKind(word) || word.includes('://') || word.startsWith('www.')) continue
    const ext = word.slice(word.lastIndexOf('.') + 1).toLowerCase()
    const bucket = byExt.get(ext)
    if (!bucket) continue
    const lastSlash = word.lastIndexOf('/')
    const base = lastSlash >= 0 ? word.slice(lastSlash + 1) : word
    if (madeKind(base) && bucketContainsFile(bucket, base)) {
      add(word)
      continue
    }
    // Check suffixes of `base` (e.g. a non-ASCII prefix glued before a filename).
    const chars = Array.from(base)
    for (let at = 1; at < chars.length; at++) {
      const tail = chars.slice(at).join('')
      if (madeKind(tail) && bucketContainsFile(bucket, tail)) {
        add(tail)
        break
      }
    }
  }
  return out
}

export interface ArtifactItem {
  path: string
  summary: string
  requestFeedback: boolean
}

/** User-facing artifacts written or updated by the agent (`ArtifactMetadata.UserFacing`). */
export function artifacts(run: Item[]): ArtifactItem[] {
  const byPath = new Map<string, ArtifactItem>()
  for (const item of run) {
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

/** User-facing artifacts in `items[start..end]`, with relative paths resolved against `cwd`. */
export function turnArtifacts(items: Item[], start: number, end: number, cwd: string): ArtifactItem[] {
  const base = cwd.replace(/\/+$/, '')
  return artifacts(items.slice(start, end)).map((a) => ({
    ...a,
    path:
      a.path.startsWith('/') || a.path.startsWith('~/') || !base ? a.path : `${base}/${a.path.replace(/^\.\//, '')}`,
  }))
}

/** What a run of tool calls did, by kind. */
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

export function summarize(run: Item[]): Summary {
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

/** "Ran 3 commands, edited 2 files", in the active language. */
export function describe(s: Summary): string {
  const text = PHRASES.filter(([k]) => s[k] > 0)
    .map(([k, one, many]) => (s[k] === 1 ? t(one) : tf(many, s[k])))
    .join(t(', '))
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** The kinds of call made and how many, in the order the summary names them. */
export function counts(s: Summary): [string, number][] {
  const list: [string, number][] = [
    ['shell', s.commands],
    ['edit', s.edited],
    ['read', s.read],
    ['search', s.searches],
    ['fetch', s.fetches],
    ['sub_agent', s.agents],
    ['workflow', s.workflows],
    ['plan', s.plans],
    ['other', s.other],
  ]
  return list.filter(([, n]) => n > 0)
}

// ---------------------------------------------------------------------------
// A turn, read off the items

const msOf = (iso: string | undefined): number | undefined => {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : undefined
}

const sameDay = (a: number, b: number): boolean => {
  const da = new Date(a)
  const db = new Date(b)
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate()
}

const atOf = (item: Item | undefined): string | undefined =>
  item && (item.kind === 'user' || item.kind === 'assistant' || item.kind === 'tool' || item.kind === 'handoff')
    ? item.at
    : undefined

/** Total elapsed seconds for a turn (`start..end`): from its user message to its latest timestamped item. */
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

/** A done turn's work (`start..end`), with how long the turn took: from the user's message to its reply. */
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

/** What a turn's work did, and the lines its edits added and took out. */
export function workSummary(items: Item[], start: number, end: number): [Summary, number, number] {
  const run = items.slice(start, end)
  const [a, r] = changes(run).reduce(([a, r], c) => [a + c.added, r + c.removed], [0, 0])
  return [summarize(run), a, r]
}

/** The start of the turn the item at `index` is in (after its human user message). */
export function turnStart(items: Item[], index: number): number {
  for (let i = index - 1; i >= 0; i--) if (isHumanTurnStart(items[i])) return i + 1
  return 0
}

/** Compact settled turn summary from precomputed TurnMeta: "用时 47s · 6 步" / "Took 47s · 6 steps". */
export function formatTurnMeta(meta: Pick<TurnMeta, 'took' | 'steps'>, zh: boolean, includeDuration = true): string {
  const parts: string[] = []
  if (includeDuration && meta.took !== undefined) parts.push(tookLabel(meta.took, zh))
  if (meta.steps > 0) parts.push(zh ? `${meta.steps} 步` : meta.steps === 1 ? '1 step' : `${meta.steps} steps`)
  return parts.join(' · ')
}

/** What the turn that the reply at `reply` ends took: "用时 47s · 6 步" / "Took 47s · 6 steps". */
export function turnStats(items: Item[], reply: number, zh: boolean, includeDuration = true): string {
  const [tl, took] = workTally(items, turnStart(items, reply), reply)
  return formatTurnMeta({ took, steps: tl.calls }, zh, includeDuration)
}

/** The files a turn made, each a path to open: one named relative to the conversation's folder, under it. */
export function turnMade(items: Item[], start: number, end: number, cwd: string): string[] {
  const paths = made(items.slice(start, end)).map((p) =>
    p.startsWith('/') || p.startsWith('~/') || !cwd ? p : `${cwd.replace(/\/+$/, '')}/${p.replace(/^\.\//, '')}`,
  )
  // Each once: the call that wrote it names it in full, the reply often by its name alone.
  return [...new Set(paths)]
}

/** The conversation's turns, for the rail beside it: each human message's row, first line, and its reply preview. */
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

/** About how many tokens `text` is: four letters of English to a token, a character of Chinese to one. */
export function tokensIn(text: string): number {
  let narrow = 0
  let wide = 0
  for (const c of text) {
    if (c.charCodeAt(0) < 128) narrow++
    else wide++
  }
  return Math.floor(narrow / 4) + wide
}

/** "3.2k", "860". */
export function shortCount(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}
