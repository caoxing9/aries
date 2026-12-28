import { type Subagent, sortSubagents } from './conversation'
import {
  type Agent,
  groupWorkersByPhase,
  isRunning,
  isWaitingOnWorkers,
  isWorkerActionableForApply,
  type WorkerOutcome,
  workerOutcome,
  workerUrgencyRank,
} from './model'
import { conversationTitle } from './sidebar'

export type ChildKind = 'worker' | 'native'

export type NativeCapabilityKind = 'subagent' | 'swarm' | 'workflow'

export interface ChildOrigin {
  nativeKind?: NativeCapabilityKind
  badge?: string
}

export function nativeOrigin(sub: Pick<Subagent, 'swarm'>): ChildOrigin {
  return sub.swarm ? { nativeKind: 'swarm', badge: 'Swarm' } : { nativeKind: 'subagent', badge: 'Native' }
}

export function workerOrigin(worker: Pick<Agent, 'provider' | 'lineage'>, parentProvider?: string): ChildOrigin {
  const role = worker.lineage?.role
  if (role === 'side') return { badge: 'Side chat' }
  if (role === 'reviewer') return { badge: 'Review' }
  if (role === 'compare') return { badge: 'Compare' }
  if (parentProvider && worker.provider === parentProvider) return { badge: 'Standalone' }
  return {}
}

export function childOrigin(child: UnifiedChild, parentProvider?: string): ChildOrigin {
  if (child.kind === 'native') return nativeOrigin(child.subagent)
  return workerOrigin(child.worker, parentProvider)
}

export type ChildRef = {
  kind: ChildKind
  parentId: string
  id: string
}

export type UnifiedChild =
  | {
      kind: 'worker'
      id: string
      parentId: string
      worker: Agent
      provider: string
      seq?: number
    }
  | {
      kind: 'native'
      id: string
      parentId: string
      subagent: Subagent
      provider: string
      seq?: number
    }

export type ChildRoleKey = 'Task' | 'Review' | 'Side chat' | 'Compare' | 'Native' | 'Swarm'

export const SUBTASK_NAME_PRESETS = [
  { id: 'seq-role-title', template: '#{n} {role} · {title}', labelKey: '#1 Role · Title' },
  { id: 'padded-role-title', template: '{nn} {role} · {title}', labelKey: '01 Role · Title' },
  { id: 'seq-title', template: '#{n} {title}', labelKey: '#1 Title' },
  { id: 'padded-title', template: '{nn} {title}', labelKey: '01 Title' },
  { id: 'provider-title', template: '[{provider}] {title}', labelKey: '[Provider] Title' },
  { id: 'title-only', template: '{title}', labelKey: 'Title only' },
] as const

export type SubtaskNamePreset = (typeof SUBTASK_NAME_PRESETS)[number]
export type SubtaskNameFormat = SubtaskNamePreset['template']

export const DEFAULT_SUBTASK_NAME_FORMAT: SubtaskNameFormat = '#{n} {role} · {title}'

export function isSubtaskNameFormat(value: unknown): value is SubtaskNameFormat {
  return typeof value === 'string' && SUBTASK_NAME_PRESETS.some((p) => p.template === value)
}

export function normalizeSubtaskNameFormat(value: unknown): SubtaskNameFormat {
  return isSubtaskNameFormat(value) ? value : DEFAULT_SUBTASK_NAME_FORMAT
}

export interface ChildNameFormatContext {
  seq?: number
  roleKey: ChildRoleKey
  rawTitle: string
  providerLabel?: string
  modelLabel?: string
}

export type ChildNameSegmentKind = 'index' | 'meta' | 'title' | 'sep'

export interface ChildNameSegment {
  kind: ChildNameSegmentKind
  text: string
}

export interface ChildDisplayName {
  seq?: number
  roleKey: ChildRoleKey
  title: string
}

export function templateIncludesRole(template?: string): boolean {
  const tpl = template?.trim() || DEFAULT_SUBTASK_NAME_FORMAT
  return /\{role\}/i.test(tpl)
}

export function workerRoleKey(role?: string): ChildRoleKey {
  if (role === 'reviewer') return 'Review'
  if (role === 'side') return 'Side chat'
  if (role === 'compare') return 'Compare'
  return 'Task'
}

export function childRoleKey(child: UnifiedChild): ChildRoleKey {
  if (child.kind === 'native') return child.subagent.swarm ? 'Swarm' : 'Native'
  return workerRoleKey(child.worker.lineage?.role)
}

export function childDistinctBadge(
  child: UnifiedChild,
  parentProvider?: string,
  template: string = DEFAULT_SUBTASK_NAME_FORMAT,
): string | undefined {
  const badge = childOrigin(child, parentProvider).badge
  if (!badge) return undefined
  if (templateIncludesRole(template) && badge === childRoleKey(child)) return undefined
  return badge
}

const ROLE_PREFIX_PATTERNS: Record<ChildRoleKey, RegExp> = {
  Review: /^(?:review|审查|代码审查)\s*[·:：\-—/]\s*/i,
  'Side chat': /^(?:\/btw\s+|(?:side\s*chat|旁聊)\s*[·:：\-—/]\s*)/i,
  Compare: /^(?:compare|对比)\s*[·:：\-—/]\s*/i,
  Task: /^(?:task|worker|subtask|sub-?agent|任务|子任务|子智能体)\s*[·:：\-—/]\s*/i,
  Swarm: /^swarm\s*[·:：\-—/]\s*/i,
  Native: /^(?:native|sub-?agent|原生|子智能体)\s*[·:：\-—/]\s*/i,
}

export function normalizeChildTitle(raw: string, roleKey: ChildRoleKey, stripRolePrefix = true): string {
  const collapsed = raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:#{1,6}\s+|[-*•]\s+)/, '')
    .trim()
  if (!collapsed) return ''
  if (!stripRolePrefix) return collapsed
  const stripped = collapsed.replace(ROLE_PREFIX_PATTERNS[roleKey], '').trim()
  return stripped || collapsed
}

export function childNameContext(
  child: UnifiedChild,
  extra?: { providerLabel?: string; modelLabel?: string },
): ChildNameFormatContext {
  return {
    ...(child.seq !== undefined ? { seq: child.seq } : {}),
    roleKey: childRoleKey(child),
    rawTitle: childTitle(child),
    providerLabel: extra?.providerLabel,
    modelLabel: extra?.modelLabel,
  }
}

const MATCHING_CLOSE: Record<string, string> = { '[': ']', '(': ')', '【': '】' }
const TOKEN_EXPR_RE =
  /(\[|\(|【)\{(n|nn|role|provider|model|title)\}(\]|\)|】)|(#)?\{(n|nn)\}|\{(role|provider|model|title)\}/gi
const ONLY_SEP_RE = /^[\s·•:：\-—/|]+$/

export function formatChildNameSegments(
  ctx: ChildNameFormatContext,
  template: string = DEFAULT_SUBTASK_NAME_FORMAT,
  translate: (key: string) => string = (k) => k,
): ChildNameSegment[] {
  const tpl = template?.trim() ? template : DEFAULT_SUBTASK_NAME_FORMAT
  const hasRole = /\{role\}/i.test(tpl)
  const cleanTitle = normalizeChildTitle(ctx.rawTitle, ctx.roleKey, hasRole)

  const resolveToken = (name: string): { kind: ChildNameSegmentKind; value: string } => {
    switch (name.toLowerCase()) {
      case 'n':
        return { kind: 'index', value: ctx.seq !== undefined ? String(ctx.seq) : '' }
      case 'nn':
        return { kind: 'index', value: ctx.seq !== undefined ? String(ctx.seq).padStart(2, '0') : '' }
      case 'role':
        return { kind: 'meta', value: translate(ctx.roleKey) }
      case 'provider':
        return { kind: 'meta', value: ctx.providerLabel?.trim() ?? '' }
      case 'model':
        return { kind: 'meta', value: ctx.modelLabel?.trim() ?? '' }
      case 'title':
        return { kind: 'title', value: cleanTitle }
      default:
        return { kind: 'sep', value: '' }
    }
  }

  const raw: ChildNameSegment[] = []
  let last = 0
  TOKEN_EXPR_RE.lastIndex = 0
  for (let m = TOKEN_EXPR_RE.exec(tpl); m; m = TOKEN_EXPR_RE.exec(tpl)) {
    if (m.index > last) {
      raw.push({ kind: 'sep', text: tpl.slice(last, m.index) })
    }
    if (m[1] && m[2] && m[3]) {
      const { kind, value } = resolveToken(m[2])
      if (MATCHING_CLOSE[m[1]] === m[3]) {
        if (value) raw.push({ kind, text: `${m[1]}${value}${m[3]}` })
      } else {
        raw.push({ kind: 'sep', text: m[1] })
        if (value) raw.push({ kind, text: value })
        raw.push({ kind: 'sep', text: m[3] })
      }
    } else if (m[5]) {
      const { value } = resolveToken(m[5])
      if (value) raw.push({ kind: 'index', text: `${m[4] ?? ''}${value}` })
    } else if (m[6]) {
      const { kind, value } = resolveToken(m[6])
      if (value) raw.push({ kind, text: value })
    }
    last = m.index + m[0].length
  }
  if (last < tpl.length) {
    raw.push({ kind: 'sep', text: tpl.slice(last) })
  }

  const out: ChildNameSegment[] = []
  for (const seg of raw) {
    if (!seg.text) continue
    if (seg.kind === 'sep' && ONLY_SEP_RE.test(seg.text)) {
      if (out.length === 0) continue
      const prev = out[out.length - 1]
      if (prev.kind === 'sep' && ONLY_SEP_RE.test(prev.text)) continue
      out.push({ kind: 'sep', text: seg.text.replace(/\s+/g, ' ') })
    } else {
      out.push(seg)
    }
  }
  while (out.length > 0 && out[out.length - 1].kind === 'sep' && ONLY_SEP_RE.test(out[out.length - 1].text)) {
    out.pop()
  }
  if (out.length > 0 && out[0].kind === 'sep') {
    const trimmed = out[0].text.trimStart()
    if (trimmed) out[0] = { ...out[0], text: trimmed }
    else out.shift()
  }
  if (out.length > 0 && out[out.length - 1].kind === 'sep') {
    const trimmed = out[out.length - 1].text.trimEnd()
    if (trimmed) out[out.length - 1] = { ...out[out.length - 1], text: trimmed }
    else out.pop()
  }

  if (out.length === 0) {
    const fallback = cleanTitle || translate(ctx.roleKey)
    return fallback ? [{ kind: 'title', text: fallback }] : []
  }
  return out
}

export function formatChildName(
  ctx: ChildNameFormatContext,
  template: string = DEFAULT_SUBTASK_NAME_FORMAT,
  translate: (key: string) => string = (k) => k,
): string {
  return formatChildNameSegments(ctx, template, translate)
    .map((s) => s.text)
    .join('')
}

export function childDisplayParts(child: UnifiedChild): ChildDisplayName {
  const roleKey = childRoleKey(child)
  return {
    ...(child.seq !== undefined ? { seq: child.seq } : {}),
    roleKey,
    title: normalizeChildTitle(childTitle(child), roleKey),
  }
}

export function formatChildDisplayName(parts: ChildDisplayName, translate: (key: string) => string = (k) => k): string {
  const role = translate(parts.roleKey)
  const lead = parts.seq !== undefined ? `#${parts.seq} ${role}` : role
  return parts.title ? `${lead} · ${parts.title}` : lead
}

const cmpIsoAsc = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

export function indexUnifiedChildren(workers: readonly Agent[], subagents: readonly Subagent[]): Map<string, number> {
  const orderedWorkers = [...workers].sort((a, b) => cmpIsoAsc(a.createdAt, b.createdAt) || a.id.localeCompare(b.id))
  const map = new Map<string, number>()
  let n = 1
  for (const w of orderedWorkers) map.set(`worker:${w.id}`, n++)
  for (const s of subagents) map.set(`native:${s.id}`, n++)
  return map
}

export const childKey = (child: Pick<UnifiedChild, 'kind' | 'id'>): string => `${child.kind}:${child.id}`

export const sameChildRef = (a: ChildRef | null | undefined, b: ChildRef | null | undefined): boolean =>
  !!a && !!b && a.kind === b.kind && a.parentId === b.parentId && a.id === b.id

export function nativeSubagentOutcome(sub: Subagent): WorkerOutcome {
  switch (sub.status) {
    case 'running':
      return 'running'
    case 'failed':
      return 'failed'
    case 'canceled':
      return 'canceled'
    default:
      return 'completed'
  }
}

export function childOutcome(child: UnifiedChild): WorkerOutcome {
  return child.kind === 'worker' ? workerOutcome(child.worker) : nativeSubagentOutcome(child.subagent)
}

export function isChildRunning(child: UnifiedChild): boolean {
  return child.kind === 'worker' ? isRunning(child.worker) : child.subagent.status === 'running'
}

export function isChildWaiting(child: UnifiedChild): boolean {
  return child.kind === 'worker' && child.worker.pending.length > 0
}

export function isChildLiveOrActionable(child: UnifiedChild, parent?: Agent): boolean {
  if (child.kind === 'worker') {
    return (
      isRunning(child.worker) || child.worker.pending.length > 0 || isWorkerActionableForApply(child.worker, parent)
    )
  }
  return child.subagent.status === 'running'
}

export function childUrgencyRank(child: UnifiedChild, parent?: Agent): number {
  if (child.kind === 'worker') return workerUrgencyRank(child.worker, parent)
  const out = nativeSubagentOutcome(child.subagent)
  if (out === 'running') return 1
  if (out === 'failed') return 2
  return 5
}

export function childTitle(child: UnifiedChild): string {
  if (child.kind === 'worker') return child.worker.lineage?.label || conversationTitle(child.worker)
  return child.subagent.title
}

export function nativeSubagentSubtitle(sub: Subagent): string {
  const raw = sub.swarm ? sub.subtitle.replace(/^swarm\s*·?\s*/i, '').trim() : sub.subtitle.trim()
  return raw && raw !== sub.title ? raw : ''
}

export function childDotStatus(child: UnifiedChild): 'running' | 'needs-you' | 'failed' | 'done' | '' {
  const out = childOutcome(child)
  if (out === 'waiting' || out === 'interrupted') return 'needs-you'
  if (out === 'running') return 'running'
  if (out === 'failed') return 'failed'
  if (out === 'canceled') return ''
  return 'done'
}

export function workerAsChild(parentId: string, worker: Agent, seq?: number): UnifiedChild {
  return {
    kind: 'worker',
    id: worker.id,
    parentId,
    worker,
    provider: worker.provider,
    ...(seq !== undefined ? { seq } : {}),
  }
}

export function nativeAsChild(
  parentId: string,
  subagent: Subagent,
  parentProvider: string,
  seq?: number,
): UnifiedChild {
  return {
    kind: 'native',
    id: subagent.id,
    parentId,
    subagent,
    provider: parentProvider,
    ...(seq !== undefined ? { seq } : {}),
  }
}

export function mergeUnifiedChildren(
  parentId: string,
  parent: Agent | undefined,
  workers: readonly Agent[],
  subagents: readonly Subagent[],
): UnifiedChild[] {
  const parentProvider = parent?.provider ?? ''
  const seqMap = indexUnifiedChildren(workers, subagents)
  const combined: UnifiedChild[] = [
    ...workers.map((w) => workerAsChild(parentId, w, seqMap.get(`worker:${w.id}`))),
    ...sortSubagents([...subagents]).map((s) =>
      nativeAsChild(parentId, s, parentProvider, seqMap.get(`native:${s.id}`)),
    ),
  ]
  return combined
    .map((item, idx) => ({ item, idx, rank: childUrgencyRank(item, parent) }))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((x) => x.item)
}

export function unifiedSiblingsForPanel(
  parentId: string,
  parent: Agent | undefined,
  workers: readonly Agent[],
  subagents: readonly Subagent[],
  selected: ChildRef | null,
): UnifiedChild[] {
  const parentProvider = parent?.provider ?? ''
  const seqMap = indexUnifiedChildren(workers, subagents)
  const orderedSubs = sortSubagents([...subagents])

  let scopedWorkers: Agent[]
  if (workers.length <= 4) {
    scopedWorkers = [...workers].sort((a, b) => cmpIsoAsc(a.createdAt, b.createdAt))
  } else {
    const phases = groupWorkersByPhase(workers, parent)
    const activePhase =
      selected?.kind === 'worker'
        ? phases.find((p) => p.workers.some((w) => w.id === selected.id))
        : (phases.find((p) => p.running) ?? phases[phases.length - 1])
    const keep = new Map<string, Agent>()
    for (const w of activePhase?.workers ?? []) keep.set(w.id, w)
    for (const w of workers) {
      if (isRunning(w) || w.pending.length > 0) keep.set(w.id, w)
    }
    scopedWorkers = [...keep.values()].sort((a, b) => cmpIsoAsc(a.createdAt, b.createdAt))
  }

  let scopedSubs: Subagent[]
  if (orderedSubs.length <= 8) {
    scopedSubs = orderedSubs
  } else {
    const selectedSub = selected?.kind === 'native' ? orderedSubs.find((s) => s.id === selected.id) : undefined
    const keep = new Map<string, Subagent>()
    for (const s of orderedSubs) {
      if (s.status === 'running' || (selectedSub && (s.id === selectedSub.id || (selectedSub.swarm && s.swarm)))) {
        keep.set(s.id, s)
      }
    }
    for (const s of orderedSubs.slice(-4)) keep.set(s.id, s)
    scopedSubs = orderedSubs.filter((s) => keep.has(s.id))
  }

  return [
    ...scopedWorkers.map((w) => workerAsChild(parentId, w, seqMap.get(`worker:${w.id}`))),
    ...scopedSubs.map((s) => nativeAsChild(parentId, s, parentProvider, seqMap.get(`native:${s.id}`))),
  ]
}

export interface UnifiedChildrenSummary {
  all: UnifiedChild[]
  liveOrActionable: UnifiedChild[]
  totalCount: number
  runningCount: number
  waitingCount: number
  actionableCount: number
  failedCount: number
  interruptedCount: number
  canceledCount: number
  completedCount: number
  participantProviders: string[]
  featured?: UnifiedChild
}

export function resolvePanelSelectedChild(
  parentId: string,
  parent: Agent | undefined,
  workers: readonly Agent[],
  subagents: readonly Subagent[],
  openWorker: { parentId: string; workerId: string } | null | undefined,
  openSub: { parentId: string; id: string } | null | undefined,
): ChildRef | null {
  if (openSub && openSub.parentId === parentId && subagents.some((x) => x.id === openSub.id)) {
    return { kind: 'native', parentId, id: openSub.id }
  }
  if (
    openWorker &&
    openWorker.parentId === parentId &&
    workers.some((w) => w.id === openWorker.workerId && !w.archived)
  ) {
    return { kind: 'worker', parentId, id: openWorker.workerId }
  }
  const first = mergeUnifiedChildren(parentId, parent, workers, subagents)[0]
  return first ? { kind: first.kind, parentId, id: first.id } : null
}

export function summarizeUnifiedChildren(
  parentId: string,
  parent: Agent | undefined,
  workers: readonly Agent[],
  subagents: readonly Subagent[],
  sortOrder?: SubtaskSortOrder,
): UnifiedChildrenSummary {
  const merged = mergeUnifiedChildren(parentId, parent, workers, subagents)
  const all = sortOrder ? orderUnifiedChildren(merged, parent, sortOrder) : merged
  const liveOrActionable = all.filter((c) => isChildLiveOrActionable(c, parent))
  let runningCount = 0
  let waitingCount = 0
  let actionableCount = 0
  let failedCount = 0
  let interruptedCount = 0
  let canceledCount = 0
  let completedCount = 0

  for (const c of all) {
    const out = childOutcome(c)
    if (out === 'waiting') waitingCount++
    else if (out === 'running') runningCount++
    else if (out === 'failed') failedCount++
    else if (out === 'interrupted') interruptedCount++
    else if (out === 'canceled') canceledCount++
    else {
      completedCount++
      if (c.kind === 'worker' && isWorkerActionableForApply(c.worker, parent)) actionableCount++
    }
  }

  const providerSource = liveOrActionable.length > 0 ? liveOrActionable : all
  const seen = new Set<string>()
  const participantProviders: string[] = []
  for (const c of providerSource) {
    if (c.provider && !seen.has(c.provider)) {
      seen.add(c.provider)
      participantProviders.push(c.provider)
    }
  }

  return {
    all,
    liveOrActionable,
    totalCount: all.length,
    runningCount,
    waitingCount,
    actionableCount,
    failedCount,
    interruptedCount,
    canceledCount,
    completedCount,
    participantProviders,
    featured: all[0],
  }
}

export const SIDEBAR_TREE_MAX_VISIBLE_MIN = 1
export const SIDEBAR_TREE_MAX_VISIBLE_MAX = 15
export const DEFAULT_SIDEBAR_TREE_MAX_VISIBLE = 5

export function clampSidebarTreeMaxVisible(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_SIDEBAR_TREE_MAX_VISIBLE
  return Math.min(SIDEBAR_TREE_MAX_VISIBLE_MAX, Math.max(SIDEBAR_TREE_MAX_VISIBLE_MIN, Math.round(value)))
}

export type SubtaskSortOrder = 'asc' | 'desc'

export const DEFAULT_SUBTASK_SORT_ORDER: SubtaskSortOrder = 'asc'

export function isSubtaskSortOrder(value: unknown): value is SubtaskSortOrder {
  return value === 'desc' || value === 'asc'
}

export interface SidebarTreeSelection {
  visible: UnifiedChild[]
  totalCount: number
  runningCount: number
  waitingCount: number
  hasAttention: boolean
}

function compareBySeq(a: UnifiedChild, b: UnifiedChild, order: SubtaskSortOrder): number {
  const sa = a.seq ?? 0
  const sb = b.seq ?? 0
  return order === 'asc' ? sa - sb : sb - sa
}

export function orderUnifiedChildren(
  children: readonly UnifiedChild[],
  parent: Agent | undefined,
  order: SubtaskSortOrder = DEFAULT_SUBTASK_SORT_ORDER,
): UnifiedChild[] {
  const activeTier = (c: UnifiedChild): number => {
    if (isChildWaiting(c)) return 0
    if (isChildRunning(c)) return 1
    if (isChildLiveOrActionable(c, parent)) return 2
    return 3
  }
  return [...children].sort((a, b) => activeTier(a) - activeTier(b) || compareBySeq(a, b, order))
}

export function selectSidebarTreeChildren(
  parentId: string,
  parent: Agent | undefined,
  workers: readonly Agent[],
  subagents: readonly Subagent[],
  opts: {
    showCompleted: boolean
    selectedChild?: ChildRef | null
    sortOrder?: SubtaskSortOrder
  },
): SidebarTreeSelection {
  const parentProvider = parent?.provider ?? ''
  const seqMap = indexUnifiedChildren(workers, subagents)
  const allChildren: UnifiedChild[] = [
    ...workers.map((w) => workerAsChild(parentId, w, seqMap.get(`worker:${w.id}`))),
    ...subagents.map((s) => nativeAsChild(parentId, s, parentProvider, seqMap.get(`native:${s.id}`))),
  ]

  const eligible = allChildren.filter((child) => {
    if (opts.showCompleted) return true
    if (isChildLiveOrActionable(child, parent)) return true
    return sameChildRef(opts.selectedChild, { kind: child.kind, parentId, id: child.id })
  })

  const visible = orderUnifiedChildren(eligible, parent, opts.sortOrder ?? DEFAULT_SUBTASK_SORT_ORDER)
  let runningCount = 0
  let waitingCount = 0
  let hasAttention = false
  for (const child of eligible) {
    if (isChildWaiting(child)) waitingCount++
    else if (isChildRunning(child)) runningCount++
    if (isChildLiveOrActionable(child, parent)) hasAttention = true
  }

  return {
    visible,
    totalCount: eligible.length,
    runningCount,
    waitingCount,
    hasAttention,
  }
}

export interface InlineTraySelection {
  children: UnifiedChild[]
  visible: boolean
}

export function selectInlineTrayChildren(summary: UnifiedChildrenSummary, showCompleted: boolean): InlineTraySelection {
  const children = showCompleted ? summary.all : summary.liveOrActionable
  const visible =
    children.length > 0 && (children.length > 1 || children.some((c) => !isChildRunning(c) && !isChildWaiting(c)))
  return { children, visible }
}

export type DockCrownMode = 'hidden' | 'settled' | 'single' | 'group' | 'fanout'

export interface DockCompletedGroup {
  bucket: 'recent' | 'earlier'
  items: UnifiedChild[]
}

export interface SubagentDockModel {
  active: UnifiedChild[]
  completed: UnifiedChild[]
  completedGroups: DockCompletedGroup[]
  waitingChild?: UnifiedChild
  runningCount: number
  waitingCount: number
  doneInActiveCount: number
  totalActiveCount: number
  completedCount: number
  waitingOnWorkers: boolean
  crownMode: DockCrownMode
  hasSubagents: boolean
}

const DOCK_RECENT_WINDOW_MS = 15 * 60 * 1000
const DOCK_FANOUT_THRESHOLD = 5

function childUpdatedMs(child: UnifiedChild): number | undefined {
  if (child.kind !== 'worker') return undefined
  const raw = child.worker.updatedAt || child.worker.createdAt
  if (!raw) return undefined
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : undefined
}

function belongsToCurrentActiveWave(
  child: UnifiedChild,
  activeWakeGroups: Set<string>,
  turnFloorMs: number | undefined,
): boolean {
  if (child.kind === 'worker') {
    const gid = child.worker.lineage?.wakeGroupId?.trim()
    if (gid && activeWakeGroups.has(gid)) return true
    if (turnFloorMs !== undefined) {
      const ms = childUpdatedMs(child)
      if (ms !== undefined && ms >= turnFloorMs) return true
    }
    return false
  }
  return false
}

export function projectSubagentDock(
  parentId: string,
  parent: Agent | undefined,
  workers: readonly Agent[],
  subagents: readonly Subagent[],
  opts?: { sortOrder?: SubtaskSortOrder; nowMs?: number },
): SubagentDockModel {
  const sortOrder = opts?.sortOrder ?? DEFAULT_SUBTASK_SORT_ORDER
  const nowMs = opts?.nowMs ?? Date.now()
  const summary = summarizeUnifiedChildren(parentId, parent, workers, subagents, sortOrder)
  const waitingOnWorkers = !!parent && isWaitingOnWorkers(parent) && !isRunning(parent)

  const liveSet = new Set<string>()
  const activeWakeGroups = new Set<string>()
  let hasRunningOrWaiting = false
  for (const c of summary.all) {
    if (isChildRunning(c) || isChildWaiting(c)) {
      liveSet.add(childKey(c))
      hasRunningOrWaiting = true
      if (c.kind === 'worker') {
        const gid = c.worker.lineage?.wakeGroupId?.trim()
        if (gid) activeWakeGroups.add(gid)
      }
    }
  }

  const rawTurnFloor = parent?.lastUserMessageAt ? Date.parse(parent.lastUserMessageAt) : NaN
  const turnFloorMs = Number.isFinite(rawTurnFloor) ? rawTurnFloor : undefined

  const active: UnifiedChild[] = []
  const completed: UnifiedChild[] = []
  for (const c of summary.all) {
    const key = childKey(c)
    if (liveSet.has(key) || (hasRunningOrWaiting && belongsToCurrentActiveWave(c, activeWakeGroups, turnFloorMs))) {
      active.push(c)
    } else {
      completed.push(c)
    }
  }

  const orderedCompleted = [...completed].sort((a, b) => compareBySeq(a, b, 'desc'))
  const recent: UnifiedChild[] = []
  const earlier: UnifiedChild[] = []
  let untimedRecent = 0
  for (const c of orderedCompleted) {
    const ms = childUpdatedMs(c)
    if (ms !== undefined) {
      if (nowMs - ms <= DOCK_RECENT_WINDOW_MS) recent.push(c)
      else earlier.push(c)
    } else if (untimedRecent < 3) {
      recent.push(c)
      untimedRecent++
    } else {
      earlier.push(c)
    }
  }
  const completedGroups: DockCompletedGroup[] = []
  if (recent.length) completedGroups.push({ bucket: 'recent', items: recent })
  if (earlier.length) completedGroups.push({ bucket: 'earlier', items: earlier })

  let waitingChild: UnifiedChild | undefined
  let runningCount = 0
  let waitingCount = 0
  let doneInActiveCount = 0

  for (const c of active) {
    if (isChildWaiting(c)) {
      waitingCount++
      if (!waitingChild) waitingChild = c
    } else if (isChildRunning(c)) {
      runningCount++
    } else {
      doneInActiveCount++
    }
  }

  const totalActiveCount = active.length
  const completedCount = completed.length
  const hasSubagents = totalActiveCount > 0 || completedCount > 0 || waitingOnWorkers

  let crownMode: DockCrownMode = 'hidden'
  if (hasSubagents) {
    if (totalActiveCount >= DOCK_FANOUT_THRESHOLD) crownMode = 'fanout'
    else if (totalActiveCount === 1 && !waitingOnWorkers) crownMode = 'single'
    else if (totalActiveCount > 0 || waitingOnWorkers) crownMode = 'group'
    else crownMode = 'settled'
  }

  return {
    active,
    completed: orderedCompleted,
    completedGroups,
    waitingChild,
    runningCount,
    waitingCount,
    doneInActiveCount,
    totalActiveCount,
    completedCount,
    waitingOnWorkers,
    crownMode,
    hasSubagents,
  }
}

export interface CollabHeaderSelection {
  children: UnifiedChild[]
  featured?: UnifiedChild
  hasFailed: boolean
  participantProviders: string[]
}

export function selectCollabHeaderChildren(
  summary: UnifiedChildrenSummary,
  showCompleted: boolean,
): CollabHeaderSelection {
  const children = showCompleted ? summary.all : summary.liveOrActionable
  const seen = new Set<string>()
  const participantProviders: string[] = []
  let hasFailed = false
  for (const c of children) {
    if (childOutcome(c) === 'failed') hasFailed = true
    if (c.provider && !seen.has(c.provider)) {
      seen.add(c.provider)
      participantProviders.push(c.provider)
    }
  }
  return {
    children,
    featured: children[0],
    hasFailed,
    participantProviders,
  }
}
