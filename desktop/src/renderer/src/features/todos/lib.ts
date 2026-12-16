// Pure helpers for Follow-ups ("待办"): categorization, logarithmic multi-year
// time horizon bucketing, monthly grouping, and formatting.

import type { HorizonBucketDef, HorizonBucketKey, TodoItem } from './types'

const DAY_MS = 24 * 60 * 60 * 1000

export const HORIZON_BUCKETS: HorizonBucketDef[] = [
  { key: 'this_week', name: '本周', far: false },
  { key: 'next_week', name: '下周', far: false },
  { key: 'next_month', name: '下个月', far: false },
  { key: 'next_quarter', name: '下季度', far: true },
  { key: 'half_year', name: '半年后', far: true },
  { key: 'next_year', name: '跨年', far: true },
]

export function isNowItem(item: TodoItem): boolean {
  return (
    item.status === 'proposed' || item.status === 'due' || item.status === 'checking' || item.status === 'executing'
  )
}

export function isLaterItem(item: TodoItem): boolean {
  return item.status === 'scheduled'
}

export function isDoneItem(item: TodoItem): boolean {
  return item.status === 'done' || item.status === 'auto_resolved'
}

export function isCheckableItem(item: TodoItem): boolean {
  return item.check.kind !== 'none'
}

export type CardFilterKind = 'all' | 'feishu' | 'check' | 'proposal'

export function cardCategory(item: TodoItem): Exclude<CardFilterKind, 'all'> {
  if (item.status === 'proposed') return 'proposal'
  if (item.action.kind === 'plugin_action' || item.action.kind === 'mock_message') return 'feishu'
  if (item.check.kind !== 'none') return 'check'
  return 'check'
}

export function avatarChar(item: TodoItem): string {
  const av = item.who?.avatar?.trim()
  if (av) return av.slice(0, 2)
  const name = item.who?.name?.trim()
  if (name) return name.slice(0, 1)
  return '待'
}

export function primaryActionLabel(item: TodoItem): string {
  if (item.status === 'proposed') return '先记下'
  switch (item.action.kind) {
    case 'plugin_action':
      return item.action.label || '发送提醒'
    case 'mock_message':
      return item.action.label || `提醒 ${item.action.recipient}`
    case 'start_agent':
      return item.action.label || '继续处理'
    case 'none':
      return item.check.kind !== 'none' ? '查一下' : '标为完成'
  }
}

export function draftTextOf(item: TodoItem): string {
  switch (item.action.kind) {
    case 'plugin_action':
      return item.action.draftText ?? ''
    case 'mock_message':
      return item.action.draftText
    case 'start_agent':
      return item.action.prompt
    case 'none':
      return ''
  }
}

export function hasEditableDraft(item: TodoItem): boolean {
  return (
    item.action.kind === 'plugin_action' || item.action.kind === 'mock_message' || item.action.kind === 'start_agent'
  )
}

/** Exact destination resolved from the action payload itself (not just display `who.name`). */
export function actionRecipientOf(item: TodoItem): string | null {
  if (item.action.kind === 'mock_message') {
    return item.action.recipient.trim() || null
  }
  if (item.action.kind === 'plugin_action') {
    const paramAuthor =
      typeof item.action.params?.author === 'string' ? item.action.params.author.trim().replace(/^@/, '') : ''
    if (paramAuthor) return paramAuthor
    const handle = item.who?.handle?.trim().replace(/^@/, '')
    if (handle) return handle
    return item.who?.name?.trim() || null
  }
  return null
}

/** Exact verified outgoing preview shown before confirming an external send. */
export function outgoingPreviewOf(
  item: TodoItem,
  draftOverride?: string,
): { channel: string; recipient: string; text: string } | null {
  if (item.action.kind !== 'plugin_action' && item.action.kind !== 'mock_message') {
    return null
  }
  const recipient = actionRecipientOf(item)
  if (!recipient) return null
  const channel =
    item.action.kind === 'mock_message' ? (item.action.channel === 'feishu' ? '飞书' : item.action.channel) : '飞书'
  const baseDraft = (draftOverride ?? draftTextOf(item)).trim()
  const url =
    item.action.kind === 'plugin_action'
      ? (typeof item.action.params?.url === 'string' ? item.action.params.url.trim() : '') ||
        item.ref?.url?.trim() ||
        ''
      : ''
  let text = baseDraft || (item.ref?.number ? `方便看下之前 PR #${item.ref.number} 里留的兼容代码吗？` : item.title)
  if (url && !text.includes(url)) {
    text = `${text}\n${url}`
  }
  return { channel, recipient, text }
}

/** Segment-safe path prefix check (avoids `/repo` matching `/repo-2`). */
export function pathWithinRoot(cwd: string, rootPath: string): boolean {
  const normCwd = cwd.replace(/\/+$/, '')
  const normRoot = rootPath.replace(/\/+$/, '')
  if (!normCwd || !normRoot) return false
  return normCwd === normRoot || normCwd.startsWith(`${normRoot}/`)
}

const ARIES_TODO_PROPOSE_NAMES = new Set([
  'mcp__aries_todo__todo_propose',
  'mcp__plugin_aries-todo_aries_todo__todo_propose',
  'aries_todo/todo_propose',
  'aries_todo.todo_propose',
  'aries-todo/todo_propose',
  'aries-todo.todo_propose',
])

export function isAriesTodoProposeTool(name: string): boolean {
  return ARIES_TODO_PROPOSE_NAMES.has(name)
}

function collectText(value: unknown, depth = 0): string {
  if (depth > 4 || value == null) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map((v) => collectText(v, depth + 1)).join('\n')
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const parts: string[] = []
    if (typeof obj.text === 'string') parts.push(obj.text)
    if (obj.content !== undefined) parts.push(collectText(obj.content, depth + 1))
    if (obj.output !== undefined) parts.push(collectText(obj.output, depth + 1))
    if (obj.result !== undefined) parts.push(collectText(obj.result, depth + 1))
    return parts.join('\n')
  }
  return ''
}

/** Extracts `[td_...]` from either plain string outputs (Claude/ACP) or structured MCP result objects (Codex). */
export function extractProposedTodoId(output: unknown): string | null {
  const text = collectText(output)
  if (!text) return null
  const m = /\[(td_[A-Za-z0-9_-]+)\]/.exec(text)
  return m ? m[1] : null
}

export function codeLocOf(item: TodoItem): string {
  if (item.ref?.file) {
    return item.ref.line ? `${item.ref.file}:${item.ref.line}` : item.ref.file
  }
  return item.summary || item.origin.label
}

export function cardBadgeOf(item: TodoItem): { text: string; tone: 'live' | 'warn' | 'muted' } {
  if (item.status === 'proposed') {
    return { text: item.ref?.badge || '新发现', tone: 'live' }
  }
  if (item.status === 'checking') {
    return { text: '核实中…', tone: 'live' }
  }
  if (item.status === 'executing') {
    return { text: '发送中…', tone: 'live' }
  }
  if (item.check.kind !== 'none' && item.check.lastOutcome === 'still_open') {
    return { text: item.ref?.badge || '仍在主干', tone: 'warn' }
  }
  if (item.ref?.badge) {
    return { text: item.ref.badge, tone: 'muted' }
  }
  if (item.ref?.number) {
    return { text: `PR #${item.ref.number}`, tone: 'muted' }
  }
  return { text: '待处理', tone: 'muted' }
}

/** Logarithmic time horizon bucket: days -> weeks -> month -> quarter -> half-year -> multi-year. */
export function horizonBucketFor(remindAtMs: number | undefined, nowMs: number = Date.now()): HorizonBucketKey {
  if (!remindAtMs || remindAtMs <= nowMs) return 'this_week'
  const diffDays = (remindAtMs - nowMs) / DAY_MS
  if (diffDays <= 7) return 'this_week'
  if (diffDays <= 14) return 'next_week'
  if (diffDays <= 45) return 'next_month'
  if (diffDays <= 120) return 'next_quarter'
  if (diffDays <= 240) return 'half_year'
  return 'next_year'
}

/** Computes a weekday 10:00 local timestamp when dropping a card onto a horizon bucket. */
export function targetTimestampForBucket(bucket: HorizonBucketKey, nowMs: number = Date.now()): number {
  const daysByBucket: Record<HorizonBucketKey, number> = {
    this_week: 3,
    next_week: 9,
    next_month: 30,
    next_quarter: 90,
    half_year: 180,
    next_year: 365,
  }
  const d = new Date(nowMs + daysByBucket[bucket] * DAY_MS)
  d.setHours(10, 0, 0, 0)
  // Shift Saturday/Sunday to Monday 10:00.
  const dow = d.getDay()
  if (dow === 6) d.setDate(d.getDate() + 2)
  else if (dow === 0) d.setDate(d.getDate() + 1)
  return d.getTime()
}

export function bucketSubtitle(bucket: HorizonBucketKey, nowMs: number = Date.now()): string {
  const now = new Date(nowMs)
  const y = now.getFullYear()
  const m = now.getMonth() + 1
  const pad = (n: number) => String(n).padStart(2, '0')
  switch (bucket) {
    case 'this_week':
      return `${m}月`
    case 'next_week': {
      const nw = new Date(nowMs + 9 * DAY_MS)
      return `${nw.getMonth() + 1}月`
    }
    case 'next_month': {
      const nm = new Date(y, now.getMonth() + 1, 1)
      return `${nm.getFullYear()}/${pad(nm.getMonth() + 1)}`
    }
    case 'next_quarter': {
      const nq = new Date(y, now.getMonth() + 3, 1)
      return `${nq.getFullYear()}/${pad(nq.getMonth() + 1)}`
    }
    case 'half_year': {
      const hy = new Date(y, now.getMonth() + 6, 1)
      return `${hy.getFullYear()}/${pad(hy.getMonth() + 1)}`
    }
    case 'next_year':
      return `${y + 1}+`
  }
}

export function formatShortDate(tsMs: number | undefined, nowMs: number = Date.now()): string {
  if (!tsMs) return '待定'
  const now = new Date(nowMs)
  const d = new Date(tsMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  const diffDays = (tsMs - nowMs) / DAY_MS
  if (diffDays > 180 || d.getFullYear() > now.getFullYear()) {
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}`
  }
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`
}

export function formatInputDate(tsMs: number | undefined, nowMs: number = Date.now()): string {
  const d = new Date(tsMs ?? nowMs + 7 * DAY_MS)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function parseInputDate(yyyyMmDd: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(yyyyMmDd.trim())
  if (!match) return null
  const d = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 10, 0, 0, 0)
  return Number.isNaN(d.getTime()) ? null : d.getTime()
}

export function monthKeyOf(tsMs: number): string {
  const d = new Date(tsMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`
}

export function formatMonthHeading(monthKey: string, nowYear: number = new Date().getFullYear()): string {
  const [yStr, mStr] = monthKey.split('-')
  const y = Number(yStr)
  const m = Number(mStr)
  if (!y || !m) return monthKey
  return y === nowYear ? `${m} 月` : `${y} 年 ${m} 月`
}

export interface MonthChapter {
  monthKey: string
  heading: string
  items: TodoItem[]
  autoCount: number
}

export function groupCompletedByMonth(items: TodoItem[], nowYear: number = new Date().getFullYear()): MonthChapter[] {
  const map = new Map<string, TodoItem[]>()
  const sorted = [...items].sort((a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt))
  for (const item of sorted) {
    const key = monthKeyOf(item.completedAt ?? item.updatedAt)
    const bucket = map.get(key)
    if (bucket) bucket.push(item)
    else map.set(key, [item])
  }
  return Array.from(map.entries())
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([monthKey, list]) => ({
      monthKey,
      heading: formatMonthHeading(monthKey, nowYear),
      items: list,
      autoCount: list.filter((it) => it.status === 'auto_resolved').length,
    }))
}

export function emberGreeting(nowCount: number, proposedCount: number, autoResolvedCount: number): string {
  if (nowCount === 0) {
    return autoResolvedCount > 0 ? `都清干净了，顺手自动消掉 ${autoResolvedCount} 件` : '手头干净了，歇会儿吧'
  }
  if (proposedCount > 0 && nowCount === proposedCount) {
    return `刚帮你留了 ${proposedCount} 件，看一眼就行`
  }
  if (nowCount === 1) return '只剩最后 1 件了'
  if (nowCount <= 4) return `今天有 ${nowCount} 件，顺手挑一件`
  return `今天有 ${nowCount} 件，挑一件或点右上角核实`
}
